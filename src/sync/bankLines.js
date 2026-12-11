/**
 * Writing bank lines (banktransactions), shared by the scheduled run (run.js)
 * and the on-demand pull of recent lines behind hcs-app's "Pull live" button
 * (POST /api/bank/pull), so a line written either way is stored identically.
 */
import { BankTransaction } from '../server/models/kashflow.js';
import { buildUpsertUpdate, createBulkUpserter } from './upsert.js';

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
 * @param {string|null} [p.runId] the sync run writing them; null for a pull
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
