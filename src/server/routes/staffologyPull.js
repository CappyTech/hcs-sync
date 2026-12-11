import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../util/logger.js';
import { requireSyncApiKey } from '../middleware/auth.js';
import { pushLog } from '../syncController.js';
import { triggerStaffologySync } from '../../staffology/controller.js';

// Each pull is a whole Staffology sync: the employee list and every open pay run.
const staffologyPullLimiter = rateLimit({ windowMs: 60_000, max: 4, standardHeaders: true, legacyHeaders: false, message: { ok: false, message: 'Too many Staffology pulls, please slow down.' } });

/**
 * POST /api/staffology/pull — run the Staffology sync now and wait for it.
 *
 * Nothing new is fetched: this is the same read-only sync that follows every
 * KashFlow run, started on demand so an open pay run is fresh. Refused (409)
 * while one is already running or when Staffology is not configured. The
 * answer carries counts and error messages only, never anyone's details.
 *
 * The trigger is a parameter so each outcome can be staged in tests.
 */
export function makeStaffologyPullHandler({ trigger = triggerStaffologySync, log = pushLog } = {}) {
  return async (_req, res) => {
    try {
      const out = await trigger({ requestedBy: 'hcs-app' });
      if (!out.started) {
        if (out.reason === 'already-running') return res.status(409).json({ ok: false, busy: true, message: 'A Staffology sync is already running' });
        if (out.reason === 'not-configured') return res.status(409).json({ ok: false, notConfigured: true, message: 'Staffology is not configured' });
        return res.status(500).json({ ok: false, message: 'The Staffology settings could not be read' });
      }
      log({ time: Date.now(), level: 'info', message: 'API Staffology pull started', meta: { via: 'api' } });
      const result = await out.promise;
      if (!result) {
        log({ time: Date.now(), level: 'error', message: 'API Staffology pull failed', meta: { via: 'api' } });
        return res.status(500).json({ ok: false, message: 'Staffology sync failed' });
      }
      const errors = (result.errors || []).map((e) => String(e?.message || 'Step failed'));
      log({ time: Date.now(), level: errors.length ? 'error' : 'success', message: `API Staffology pull complete${errors.length ? ` with ${errors.length} problem(s)` : ''}`, meta: { payRuns: result.payRuns, errors: errors.length, via: 'api' } });
      return res.json({
        ok: errors.length === 0,
        pulledAt: new Date().toISOString(),
        employees: result.employees,
        payRuns: result.payRuns,
        entries: result.entries,
        errors,
      });
    } catch (err) {
      logger.error({ err: err.message }, 'API Staffology pull failed');
      return res.status(500).json({ ok: false, message: err.message || 'Staffology pull failed' });
    }
  };
}

const router = express.Router();

// Key-authenticated, like /api/bank/pull: hcs-app's "Pull from Staffology" button.
router.post('/api/staffology/pull', requireSyncApiKey, staffologyPullLimiter, makeStaffologyPullHandler());

export default router;
