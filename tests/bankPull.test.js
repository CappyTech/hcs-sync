/**
 * Tests for bank lines written outside the scheduled run (src/sync/bankLines.js):
 * the upsert shared with the run, and the recent-lines pull behind hcs-app's
 * "Pull live" button (POST /api/bank/pull).
 *
 * A pull must store a line exactly as the run does (keyed on the feed's
 * account plus Id), and must never hide one: a date-limited fetch says nothing
 * about older lines.
 */
import fs from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));
vi.mock('../src/util/logger.js', () => {
  const noop = vi.fn();
  return { default: { info: noop, warn: noop, error: noop, debug: noop, child: () => ({ info: noop, warn: noop, error: noop }) } };
});
vi.mock('../src/kashflow/client.js', () => ({ default: vi.fn() }));
vi.mock('../src/db/mongoose.js', () => ({ isMongooseEnabled: vi.fn(() => true), connectMongoose: vi.fn() }));
vi.mock('../src/db/mongo.js', () => ({ ensureKashflowIndexes: vi.fn() }));

import createClient from '../src/kashflow/client.js';
import { isMongooseEnabled } from '../src/db/mongoose.js';
import { BankTransaction } from '../src/server/models/kashflow.js';
import { buildUpsertUpdate } from '../src/sync/upsert.js';
import { stampBankLines, upsertBankLines } from '../src/sync/bankLines.js';

/** Capture bulk writes; report `upserted` new documents and the rest as modified. */
function stubWrites({ upserted = 0 } = {}) {
  const ops = [];
  vi.spyOn(BankTransaction.collection, 'bulkWrite').mockImplementation(async (batch) => {
    ops.push(...batch);
    return { upsertedCount: upserted, matchedCount: batch.length - upserted, modifiedCount: batch.length - upserted, upsertedIds: {} };
  });
  return ops;
}

beforeEach(() => {
  vi.restoreAllMocks();
  isMongooseEnabled.mockReturnValue(true);
  createClient.mockReset();
});

describe('stampBankLines', () => {
  it('stamps every row with the account whose feed returned it, and skips non-rows', () => {
    const rows = [{ Id: 1, AccountId: 9 }, null, 'x'];
    expect(stampBankLines(rows, 5)).toBe(rows);
    expect(rows[0].AccountId).toBe(5);
  });
});

describe('upsertBankLines', () => {
  it('upserts each row keyed on the feed account plus Id, skipping rows with no Id', async () => {
    const ops = stubWrites();
    await upsertBankLines({ rows: [{ Id: 1, AccountId: 9 }, { Id: 2 }, { Comment: 'no id' }], accountId: 5 });
    expect(ops.map((o) => o.updateOne.filter)).toEqual([{ AccountId: 5, Id: 1 }, { AccountId: 5, Id: 2 }]);
    expect(ops.every((o) => o.updateOne.upsert === true)).toBe(true);
    expect(ops[0].updateOne.update[0].$set.AccountId).toEqual({ $literal: 5 });
  });

  it('builds the write exactly as the scheduled run does', async () => {
    const ops = stubWrites();
    await upsertBankLines({ rows: [{ Id: 1, AccountId: 9, PaidOut: 10 }], accountId: 5 });
    const expected = buildUpsertUpdate({ keyField: 'Id', keyValue: 1, payload: { Id: 1, AccountId: 5, PaidOut: 10 }, runId: null, model: BankTransaction });
    // Everything but the uuid offered to a new document, which is random per build
    const noUuid = (u) => JSON.stringify(u).replace(/"uuid":\{[^}]*\{[^}]*\}\]\}/, '"uuid":"x"');
    expect(noUuid(ops[0].updateOne.update)).toBe(noUuid(expected));
    expect(noUuid(expected)).toContain('"uuid":"x"');
  });

  it('returns the upserter so the caller can read what was written', async () => {
    stubWrites({ upserted: 1 });
    const up = await upsertBankLines({ rows: [{ Id: 1 }, { Id: 2 }], accountId: 5 });
    expect(up.getStats()).toMatchObject({ upserted: 1, modified: 1 });
  });
});

