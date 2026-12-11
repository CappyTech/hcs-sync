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
import { stampBankLines, upsertBankLines, pullRecentBankLines, waitForBankPull, DEFAULT_PULL_DAYS, MAX_PULL_DAYS } from '../src/sync/bankLines.js';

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
  vi.spyOn(BankTransaction, 'countDocuments').mockResolvedValue(0);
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


describe('pullRecentBankLines', () => {
  const NOW = new Date('2026-12-11T12:00:00Z');
  const row = (Id, day = '2026-12-01') => ({ Id, AccountId: 9, Date: `${day}T00:00:00`, PaidOut: 10, Comment: 'made up' });

  /**
   * A KashFlow client whose feeds are given per account id: the pages it
   * returns in order (a flat list of rows is one page), or an Error to throw.
   */
  function stubKashflow(feeds, accounts = Object.keys(feeds).map((id) => ({ Id: Number(id) }))) {
    const listPage = vi.fn(async (accountId, params) => {
      const feed = feeds[accountId];
      if (feed instanceof Error) throw feed;
      const pages = Array.isArray(feed?.[0]) ? feed : [feed || []];
      return structuredClone(pages[(params.page || 1) - 1] || []);
    });
    const list = vi.fn(async () => accounts);
    createClient.mockResolvedValue({ bankAccounts: { list }, bankTransactions: { list: listPage } });
    return { listPage, list };
  }
  /** A full page (200 rows) of made-up lines, all on one day, ids from `firstId`. */
  const fullPage = (firstId, day) => Array.from({ length: 200 }, (_, i) => row(firstId + i, day));

  it('asks one account for the last 60 days and reports what was written', async () => {
    const ops = stubWrites({ upserted: 1 });
    const kf = stubKashflow({ 5: [row(1), row(2)] });
    const out = await pullRecentBankLines({ accountId: 5, now: NOW });
    expect(DEFAULT_PULL_DAYS).toBe(60);
    expect(kf.listPage).toHaveBeenCalledTimes(1);
    // Newest first; the start date is still sent in case KashFlow ever honours it
    expect(kf.listPage).toHaveBeenCalledWith(5, { perpage: 200, page: 1, sortcolumn: 1, order: 'desc', startdate: '2026-10-12' });
    expect(kf.list).not.toHaveBeenCalled();
    expect(out).toMatchObject({ ok: true, from: '2026-10-12', accounts: [{ accountId: 5, fetched: 2, created: 1, updated: 1 }] });
    expect(out.pulledAt).toBe(NOW.toISOString());
    expect(ops.map((o) => o.updateOne.filter)).toEqual([{ AccountId: 5, Id: 1 }, { AccountId: 5, Id: 2 }]);
  });

  it('pulls every account when none is named', async () => {
    stubWrites();
    const kf = stubKashflow({ 5: [row(1)], 6: [row(2)] });
    const out = await pullRecentBankLines({ now: NOW });
    expect(kf.list).toHaveBeenCalledTimes(1);
    expect(out.accounts.map((a) => [a.accountId, a.fetched])).toEqual([[5, 1], [6, 1]]);
  });

  it('caps how far back it will go, and falls back to 60 days for a bad value', async () => {
    stubWrites();
    const kf = stubKashflow({ 5: [] });
    expect(MAX_PULL_DAYS).toBe(120);
    expect((await pullRecentBankLines({ accountId: 5, days: 500, now: NOW })).from).toBe('2026-08-13');
    expect((await pullRecentBankLines({ accountId: 5, days: 'x', now: NOW })).from).toBe('2026-10-12');
    expect((await pullRecentBankLines({ accountId: 5, days: 0, now: NOW })).from).toBe('2026-10-12');
    expect(kf.listPage.mock.calls.map((c) => c[1].startdate)).toEqual(['2026-08-13', '2026-10-12', '2026-10-12']);
  });

  it('reports an account that fails and still pulls the others', async () => {
    const ops = stubWrites();
    stubKashflow({ 5: new Error('KashFlow said no'), 6: [row(2)] });
    const out = await pullRecentBankLines({ now: NOW });
    expect(out.ok).toBe(true);
    expect(out.accounts[0]).toEqual({ accountId: 5, fetched: 0, created: 0, updated: 0, error: 'KashFlow said no' });
    expect(ops.map((o) => o.updateOne.filter)).toEqual([{ AccountId: 6, Id: 2 }]);
  });

  it('is not ok when every account fails', async () => {
    stubWrites();
    stubKashflow({ 5: new Error('down') });
    expect((await pullRecentBankLines({ now: NOW })).ok).toBe(false);
  });

  it('never writes a row older than the cut-off', async () => {
    const ops = stubWrites();
    stubKashflow({ 5: [row(1), row(2), row(3), row(4, '2026-09-01')] });
    const out = await pullRecentBankLines({ accountId: 5, now: NOW });
    expect(out.accounts[0]).toMatchObject({ fetched: 3 });
    expect(ops.map((o) => o.updateOne.filter.Id)).toEqual([1, 2, 3]);
  });

  it('pages newest first and stops at the first page with nothing recent on it', async () => {
    const ops = stubWrites();
    const kf = stubKashflow({ 5: [
      fullPage(1000, '2026-12-01'),
      [...fullPage(2000, '2026-11-01').slice(0, 150), ...fullPage(3000, '2026-09-01').slice(0, 50)],
      fullPage(4000, '2026-08-01'),
      fullPage(5000, '2026-07-01'),
    ] });
    const out = await pullRecentBankLines({ accountId: 5, now: NOW });
    expect(kf.listPage.mock.calls.map((c) => c[1].page)).toEqual([1, 2, 3]);
    expect(out.accounts[0]).toMatchObject({ accountId: 5, fetched: 350 });
    expect(out.accounts[0].error).toBeUndefined();
    expect(ops.length).toBe(350);
    expect(ops.some((o) => o.updateOne.filter.Id >= 3000)).toBe(false);
  });

  it('stops at a short page without asking for another', async () => {
    stubWrites();
    const kf = stubKashflow({ 5: [fullPage(1000, '2026-12-01'), [row(1), row(2)]] });
    const out = await pullRecentBankLines({ accountId: 5, now: NOW });
    expect(kf.listPage).toHaveBeenCalledTimes(2);
    expect(out.accounts[0].fetched).toBe(202);
  });

  it('stops when KashFlow sends the same page again', async () => {
    stubWrites();
    const page = fullPage(1000, '2026-12-01');
    const kf = stubKashflow({ 5: [page, page, page] });
    const out = await pullRecentBankLines({ accountId: 5, now: NOW });
    expect(kf.listPage).toHaveBeenCalledTimes(2);
    expect(out.accounts[0].fetched).toBe(200);
  });

  it('gives up after 15 pages of recent lines, keeping what it has', async () => {
    const ops = stubWrites();
    const kf = stubKashflow({ 5: Array.from({ length: 20 }, (_, i) => fullPage(10000 * (i + 1), '2026-12-01')) });
    const out = await pullRecentBankLines({ accountId: 5, now: NOW });
    expect(kf.listPage).toHaveBeenCalledTimes(15);
    expect(out.accounts[0].fetched).toBe(3000);
    expect(ops.length).toBe(3000);
  });

  it('reports an account whose oldest lines come first when recent ones are already stored', async () => {
    // Sorting ignored: page one is wholly old, so nothing recent is seen
    const ops = stubWrites();
    stubKashflow({ 5: [fullPage(1, '2017-05-02'), fullPage(300, '2026-12-01')] });
    BankTransaction.countDocuments.mockResolvedValue(3);
    const out = await pullRecentBankLines({ accountId: 5, now: NOW });
    expect(out.ok).toBe(false);
    expect(out.accounts[0]).toEqual({ accountId: 5, fetched: 0, created: 0, updated: 0, error: 'KashFlow did not return its newest lines first' });
    expect(ops).toEqual([]);
  });

  it('never sweeps: a date-limited fetch says nothing about older lines', () => {
    const src = fs.readFileSync(new URL('../src/sync/bankLines.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/sweepMissing|missingSince:|updateMany|deleteMany|\$set/);
  });

  it('refuses when MongoDB is not configured', async () => {
    isMongooseEnabled.mockReturnValue(false);
    await expect(pullRecentBankLines({ accountId: 5, now: NOW })).rejects.toThrow('MongoDB is not configured');
  });

  // Review findings, fixed before merge

  it('marks the lines it creates as its own, so the next run does not count them as changed', async () => {
    const ops = stubWrites({ upserted: 1 });
    stubKashflow({ 5: [row(1)] });
    await pullRecentBankLines({ accountId: 5, now: NOW });
    expect(ops[0].updateOne.update[0].$set.createdByRunId).toEqual({ $ifNull: ['$createdByRunId', { $literal: 'bank-pull' }] });
  });

  it('reports an account that returns nothing when lines for those dates are already stored', async () => {
    stubWrites();
    stubKashflow({ 5: [] });
    BankTransaction.countDocuments.mockResolvedValue(3);
    const out = await pullRecentBankLines({ accountId: 5, now: NOW });
    expect(out.ok).toBe(false);
    expect(out.accounts[0]).toEqual({ accountId: 5, fetched: 0, created: 0, updated: 0, error: 'KashFlow did not return its newest lines first' });
    const [filter] = BankTransaction.countDocuments.mock.calls[0];
    expect(filter).toMatchObject({ AccountId: 5, deletedAt: null });
    expect(filter.Date.$gte).toBeInstanceOf(Date);
  });

  it('accepts an account that returns nothing when nothing recent is stored for it', async () => {
    stubWrites();
    stubKashflow({ 5: [] });
    const out = await pullRecentBankLines({ accountId: 5, now: NOW });
    expect(out.accounts[0]).toEqual({ accountId: 5, fetched: 0, created: 0, updated: 0 });
  });

  it('lets a scheduled run wait until a pull in flight has finished', async () => {
    stubWrites();
    let release;
    const listAll = vi.fn(() => new Promise((resolve) => { release = () => resolve([]); }));
    createClient.mockResolvedValue({ bankAccounts: { list: vi.fn() }, bankTransactions: { list: listAll } });
    await waitForBankPull(); // nothing in flight: returns at once
    const pull = pullRecentBankLines({ accountId: 5, now: NOW });
    await vi.waitFor(() => expect(listAll).toHaveBeenCalled());
    let waited = false;
    const waiting = waitForBankPull().then(() => { waited = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(waited).toBe(false);
    release();
    await pull;
    await waiting;
    expect(waited).toBe(true);
  });

  it('is waited for by the scheduled run before it lists bank lines', () => {
    const src = fs.readFileSync(new URL('../src/sync/run.js', import.meta.url), 'utf8');
    const stage = src.slice(src.indexOf('async function syncBankTransactions'));
    expect(stage.indexOf('await waitForBankPull()')).toBeGreaterThan(-1);
    expect(stage.indexOf('await waitForBankPull()')).toBeLessThan(stage.indexOf('bankTransactions.listAll'));
  });
});
