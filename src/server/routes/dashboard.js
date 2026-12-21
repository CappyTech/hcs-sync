import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../util/logger.js';
import progress from '../progress.js';
import { isMongooseEnabled } from '../../db/mongoose.js';
import { requireAdmin } from '../middleware/auth.js';
import {
  isRunning, lastRun, lastCounts, lastError, logs, dedupRunning, lastDedupResult,
  getEffectiveCronConfig, currentCronHealth, computeNextCronRunAtMs, triggerSync, runDashboardDedup,
} from '../syncController.js';
import { publicCronHealth } from '../cron.js';
import { state as staffology, isStaffologyConfigured, triggerStaffologySync } from '../../staffology/controller.js';

const syncLimiter = rateLimit({ windowMs: 60_000, max: 5, standardHeaders: true, legacyHeaders: false, message: 'Too many requests, please slow down.' });
const dedupLimiter = rateLimit({ windowMs: 300_000, max: 3, standardHeaders: true, legacyHeaders: false, message: 'Too many dedup requests, please slow down.' });

const router = express.Router();

// Always 200 (CI's deploy check reads .status). Public, so cron carries the
// same trimmed view as /cron/health: no run error text or run id.
router.get('/health', (_req, res) => {
  const cronHealth = currentCronHealth();
  res.json({ status: 'ok', isRunning, lastRun, cron: publicCronHealth(cronHealth) });
});

// Docker's healthcheck and outside uptime monitors read the status code: 503
// when the schedule is on and the sync is broken (no job, no successful run in
// the stale window, or several failed runs in a row). See getCronHealth().
router.get('/cron/health', (_req, res) => {
  const cronHealth = currentCronHealth();

  const isOk = cronHealth.status === 'ok' || cronHealth.status === 'disabled';
  res.status(isOk ? 200 : 503).json(publicCronHealth(cronHealth));
});
// Simple logs stub (extend later) — admin only: log lines can contain
// supplier/customer details from sync runs.
router.get('/logs', requireAdmin, (_req, res) => {
  res.render('layout', { title: 'Logs', content: 'pages/logs', logs, isRunning, lastRun, counts: lastCounts, lastError });
});
router.get('/logs.json', requireAdmin, (_req, res) => {
  res.json({ logs });
});
// Runtime status for dashboard polling
router.get('/status', (_req, res) => {
  res.json(progress.getState());
});

router.get('/', (req, res) => {
  const eff = getEffectiveCronConfig();
  const cronHealth = currentCronHealth(eff);
  const cronNextRunAt = computeNextCronRunAtMs(eff);

  // Show dedup result banner when redirected back from POST /dedup
  const dedupResult = req.query?.dedup === 'done' ? lastDedupResult : null;

  res.render('layout', {
    title: 'HCS Sync Dashboard',
    content: 'pages/index',
    isRunning,
    lastRun,
    counts: lastCounts,
    lastError,
    cronHealth,
    cronNextRunAt,
    dedupResult,
    staffology: { ...staffology, configured: isStaffologyConfigured() },
  });
});

// Staffology payroll sync on demand (it also follows every KashFlow run).
// Read-only against Staffology, so allowed while cron is on.
router.post('/staffology/run', requireAdmin, syncLimiter, async (_req, res) => {
  const out = await triggerStaffologySync({ requestedBy: 'dashboard' });
  if (!out.started) {
    if (out.reason === 'settings-unavailable') return res.redirect('/'); // the panel shows why
    return res.status(409).send(out.reason === 'not-configured'
      ? 'Staffology is not configured. Add the API key in hcs-app: Settings → Connections → Staffology.'
      : 'Staffology sync already running');
  }
  out.promise.catch(() => {});
  return res.redirect('/');
});

router.post('/run', requireAdmin, syncLimiter, async (_req, res) => {
  if (getEffectiveCronConfig().enabled) {
    return res.status(409).send('Manual runs are disabled when CRON is enabled.');
  }

  try {
    const out = await triggerSync({ requestedBy: 'dashboard' });
    if (!out.started) return res.status(409).send('Sync already running');
    // Don’t await completion for the dashboard.
    out.promise.catch(() => {});
    return res.redirect('/');
  } catch (err) {
    const msg = err?.message || 'Failed to start run';
    return res.status(500).send(msg);
  }
});

router.post('/dedup', requireAdmin, dedupLimiter, async (_req, res) => {
  if (!isMongooseEnabled()) {
    return res.status(400).send('MongoDB is not configured.');
  }
  if (isRunning) {
    return res.status(409).send('Cannot run dedup while sync is in progress.');
  }
  if (dedupRunning) {
    return res.status(409).send('Dedup is already running.');
  }

  try {
    await runDashboardDedup();
    return res.redirect('/?dedup=done');
  } catch (err) {
    logger.error({ err }, 'Dedup failed');
    return res.status(500).send(err?.message || 'Dedup failed');
  }
});

router.get('/dedup/status', requireAdmin, (_req, res) => {
  res.json({ running: dedupRunning, lastResult: lastDedupResult });
});

export default router;
