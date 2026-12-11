/**
 * Writing bank lines (banktransactions), shared by the scheduled run (run.js)
 * and the on-demand pull of recent lines behind hcs-app's "Pull live" button
 * (POST /api/bank/pull), so a line written either way is stored identically.
 */
import logger from '../util/logger.js';
import createClient from '../kashflow/client.js';
import { connectMongoose, isMongooseEnabled } from '../db/mongoose.js';
import { BankTransaction } from '../server/models/kashflow.js';
import { buildUpsertUpdate, createBulkUpserter } from './upsert.js';

/** How far back a pull looks unless told otherwise, and the most it will. */
export const DEFAULT_PULL_DAYS = 60;
export const MAX_PULL_DAYS = 120;

const DAY_MS = 86400000;
const londonDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' });
/** A moment as its London calendar day, yyyy-MM-dd; null when it is not a date. */
function dayOf(value) {
  if (value == null || value === '') return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : londonDay.format(d);
}

/**
 * Stamp each row with the account whose feed returned it. Rows are keyed on
 * that plus Id.
 *
 * KashFlow's own `AccountId` cannot carry this. An internal transfer is
 * returned by BOTH accounts' feeds — each rendered from that account's point
 * of view (PaidIn/PaidOut swapped, Balance being that account's running
 * balance, Type naming the *other* account) — but with the SAME `AccountId`
 * in both payloads. It names the account the transaction was entered against,
 * which for some rows is not even one of the accounts KashFlow lists. So it
 * does not identify the ledger line, and keying on Id alone made the two
 * feeds overwrite each other every run, with the larger account's half never
 * surviving because it is synced first.
 *
 * The feed is the only authority on which account a line belongs to.
 *
 * @returns {object[]} the same array, stamped in place
 */
export function stampBankLines(rows, accountId) {
  for (const t of rows || []) {
    if (t && typeof t === 'object' && !Array.isArray(t)) t.AccountId = accountId;
  }
  return rows;
}

/**
 * Upsert one account's bank lines, keyed on { AccountId, Id }.
 *
 * @param {object} p
 * @param {object[]} p.rows       transactions as KashFlow returned them for this account
 * @param {number} p.accountId    the account whose feed returned them
 * @param {string|null} [p.runId] the sync run writing them; a pull passes its own marker
 * @param {object|null} [p.audit] createBulkUpserter audit options
 * @returns {Promise<object>} the flushed upserter (getStats, getUpsertedFilters)
 */
export async function upsertBankLines({ rows, accountId, runId = null, audit = null }) {
  const up = createBulkUpserter(BankTransaction, { captureUpserts: true, audit });
  for (const row of stampBankLines(rows, accountId) || []) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || row.Id == null || row.Id === '') continue;
    await up.push({
      updateOne: {
        filter: { AccountId: accountId, Id: row.Id },
        update: buildUpsertUpdate({ keyField: 'Id', keyValue: row.Id, payload: row, runId, model: BankTransaction }),
        upsert: true,
      },
    });
  }
  await up.flush();
  return up;
}

/**
 * Fetch the bank lines dated in the last `days` days from KashFlow, for one
 * account or all of them, and upsert them as the scheduled run does.
 *
 * It only ever adds and updates. A date-limited fetch says nothing about
 * older lines, so nothing is hidden here: lines removed in KashFlow are still
 * dealt with by the scheduled run alone, after its grace period.
 *
 * KashFlow is asked for lines from a start date. If most of what comes back
 * is older than that, the filter was not honoured: the account is reported
 * and nothing is written for it, so a whole account is never taken as recent.
 *
 * @param {object} [p]
 * @param {number|null} [p.accountId]  one account; null for every account
 * @param {number} [p.days]            1 to MAX_PULL_DAYS, default DEFAULT_PULL_DAYS
 * @param {Date} [p.now]
 * @returns {Promise<{ ok: boolean, from: string, pulledAt: string,
 *   accounts: Array<{ accountId: number, fetched: number, created: number, updated: number, error?: string }> }>}
 */
export async function pullRecentBankLines(options = {}) {
  const pull = pullRecent(options);
  inFlight = pull;
  try {
    return await pull;
  } finally {
    if (inFlight === pull) inFlight = null;
  }
}

/** The pull in flight, if any. */
let inFlight = null;

/**
 * Resolves once no pull is in flight. The scheduled run waits on this before
 * its bank stage: a pull is refused while a run is in progress, but a run can
 * start during a pull, and its sweep must not judge lines the pull is still
 * writing as missing.
 */
export async function waitForBankPull() {
  while (inFlight) {
    try { await inFlight; } catch { /* the pull reports its own failure */ }
  }
}

/** What createdByRunId says on a line a pull created, in place of a run's id. */
const PULL_RUN_ID = 'bank-pull';

async function pullRecent({ accountId = null, days = DEFAULT_PULL_DAYS, now = new Date() } = {}) {
  if (!isMongooseEnabled()) throw new Error('MongoDB is not configured');
  await connectMongoose();

  const wanted = Number(days);
  const span = Number.isFinite(wanted) && wanted >= 1 ? Math.min(Math.floor(wanted), MAX_PULL_DAYS) : DEFAULT_PULL_DAYS;
  const from = dayOf(new Date(now.getTime() - span * DAY_MS));

  const kf = await createClient();
  const accountIds = accountId != null
    ? [accountId]
    : ((await kf.bankAccounts.list()) || []).map((a) => a?.Id ?? a?.id ?? null).filter((id) => id != null);

  const accounts = [];
  for (const id of accountIds) {
    try {
      const rows = (await kf.bankTransactions.listAll(id, { perpage: 200, startdate: from })) || [];
      // A row with no readable date is kept: it cannot be shown to be old.
      const recent = rows.filter((r) => { const day = dayOf(r?.Date); return !day || day >= from; });
      if (rows.length - recent.length > rows.length / 2) {
        logger.warn({ accountId: id, returned: rows.length, recent: recent.length, from }, 'Bank pull: KashFlow ignored the date filter; nothing written');
        accounts.push({ accountId: id, fetched: 0, created: 0, updated: 0, error: 'KashFlow ignored the date filter' });
        continue;
      }
      if (!rows.length) {
        // Nothing at all came back. If lines for these dates are already
        // stored, the start date was misread rather than the account being quiet.
        const stored = await BankTransaction.countDocuments({ AccountId: id, deletedAt: null, Date: { $gte: new Date(`${from}T00:00:00Z`) } });
        if (stored > 0) {
          logger.warn({ accountId: id, from }, 'Bank pull: KashFlow returned nothing for dates it has lines for');
          accounts.push({ accountId: id, fetched: 0, created: 0, updated: 0, error: 'KashFlow returned no lines for dates it has lines for' });
          continue;
        }
      }
      const stats = recent.length ? (await upsertBankLines({ rows: recent, accountId: id, runId: PULL_RUN_ID })).getStats() : {};
      accounts.push({ accountId: id, fetched: recent.length, created: Number(stats.upserted) || 0, updated: Number(stats.modified) || 0 });
    } catch (err) {
      logger.warn({ accountId: id, err: err.message }, 'Bank pull: failed for account');
      accounts.push({ accountId: id, fetched: 0, created: 0, updated: 0, error: err.message });
    }
  }

  return { ok: accounts.some((a) => !a.error), from, pulledAt: now.toISOString(), accounts };
}
