import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../util/logger.js';
import { pullRecentBankLines } from '../../sync/bankLines.js';
import { requireSyncApiKey } from '../middleware/auth.js';
import * as syncController from '../syncController.js';

// Each pull is several KashFlow requests per bank account.
const bankPullLimiter = rateLimit({ windowMs: 60_000, max: 6, standardHeaders: true, legacyHeaders: false, message: { ok: false, message: 'Too many bank pulls, please slow down.' } });

/**
 * POST /api/bank/pull — fetch the recent bank lines from KashFlow now.
 *
 * Body: { accountId?: number, days?: number }. No accountId means every
 * account. Refused (409) while a sync run or another bank pull is in progress:
 * the run's bank stage and a pull would write the same lines.
 *
 * The dependencies are parameters so a run in progress can be staged in tests.
 */
export function makeBankPullHandler({
  isSyncRunning = () => syncController.isRunning,
  pull = pullRecentBankLines,
  log = syncController.pushLog,
} = {}) {
  let pulling = false;
  return async (req, res) => {
    const { accountId: rawAccount, days } = req.body || {};
    let accountId = null;
    if (rawAccount != null && rawAccount !== '') {
      accountId = Number(rawAccount);
      if (!Number.isInteger(accountId) || accountId <= 0) {
        return res.status(400).json({ ok: false, message: 'accountId must be a number' });
      }
    }
    if (isSyncRunning()) return res.status(409).json({ ok: false, busy: true, message: 'A sync run is in progress' });
    if (pulling) return res.status(409).json({ ok: false, busy: true, message: 'A bank pull is already in progress' });

    pulling = true;
    const scope = accountId == null ? 'all accounts' : `account ${accountId}`;
    log({ time: Date.now(), level: 'info', message: `API bank pull started: ${scope}`, meta: { accountId, via: 'api' } });
    try {
      const result = await pull({ accountId, days });
      const accounts = (result?.accounts || []).map(({ accountId: id, fetched, created, updated, error }) => ({ accountId: id, fetched, created, updated, ...(error ? { error } : {}) }));
      log({ time: Date.now(), level: result?.ok ? 'success' : 'error', message: `API bank pull ${result?.ok ? 'complete' : 'failed'}: ${scope}`, meta: { accountId, from: result?.from, accounts, via: 'api' } });
      return res.json(result);
    } catch (err) {
      logger.error({ accountId, err: err.message }, 'API bank pull failed');
      log({ time: Date.now(), level: 'error', message: `API bank pull failed: ${scope} — ${err.message}`, meta: { accountId, error: err.message, via: 'api' } });
      return res.status(500).json({ ok: false, message: err.message || 'Bank pull failed' });
    } finally {
      pulling = false;
    }
  };
}

const router = express.Router();

// Key-authenticated, like /api/pull: hcs-app's "Pull live from KashFlow" button.
router.post('/api/bank/pull', requireSyncApiKey, bankPullLimiter, makeBankPullHandler());

export default router;
