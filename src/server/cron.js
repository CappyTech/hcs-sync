import cron from 'node-cron';
import cronParser from 'cron-parser';
import logger from '../util/logger.js';

// Health defaults. /cron/health must turn 503 when the sync is actually broken
// (Docker's healthcheck and an outside uptime monitor read the status code),
// but one failed run is normal noise — a KashFlow blip — and must not flap it.
export const DEFAULT_FAILURE_THRESHOLD = 3;
// The stale window, when not set, is this many times the longest gap between
// scheduled runs: 3 hours for the default hourly schedule.
export const STALE_INTERVALS = 3;
const FALLBACK_STALE_MS = 3 * 60 * 60 * 1000;

let job = null;
let startedAt = null;
let lastTickAt = null;
let lastTriggerAt = null;
let lastRunId = null;
let lastRunStartedAt = null;
let lastRunFinishedAt = null;
let lastRunStatus = null;
let lastRunError = null;
let lastSuccessAt = null;
let consecutiveFailures = 0;

export function startCron({ enabled, schedule, timezone, triggerSync, staleMs = 0, failureThreshold }) {
  if (!enabled) {
    logger.info('Cron disabled');
    return;
  }

  if (!cron.validate(schedule)) {
    throw new Error(`Invalid CRON_SCHEDULE: ${schedule}`);
  }

  if (job) return;
  startedAt = Date.now();

  const opts = {};
  if (timezone) opts.timezone = timezone;

  job = cron.schedule(
    schedule,
    () => runCronTick(triggerSync),
    { ...opts, scheduled: true }
  );

  logger.info({ schedule, timezone: timezone || undefined }, 'Cron enabled');

  // Return a function for health evaluation.
  return () => getCronHealth({ enabled: true, schedule, timezone, staleMs, failureThreshold });
}

/**
 * One scheduled tick: start a sync and record how it ended. Exported so tests
 * can drive the outcome bookkeeping without waiting for the clock.
 */
export async function runCronTick(triggerSync) {
  lastTickAt = Date.now();
  lastTriggerAt = lastTickAt;
  try {
    const out = await triggerSync({ requestedBy: 'cron' });
    lastRunId = out?.runId || null;
    if (!out?.started) {
      lastRunStatus = out?.reason || 'skipped';
      return;
    }
    lastRunStartedAt = Date.now();
    lastRunStatus = 'running';
    await out.promise;
    lastRunFinishedAt = Date.now();
    lastRunStatus = 'finished';
    lastRunError = null;
    lastSuccessAt = lastRunFinishedAt;
    consecutiveFailures = 0;
  } catch (err) {
    lastRunFinishedAt = Date.now();
    lastRunStatus = 'failed';
    consecutiveFailures += 1;
    lastRunError = err?.message || String(err);
    logger.error({ err: { message: err?.message, name: err?.name } }, 'Cron-triggered sync failed');
  }
}

export function stopCron() {
  try {
    job?.stop();
  } finally {
    job = null;
  }
}

export function getCronState() {
  return {
    jobRunning: Boolean(job),
    startedAt,
    lastTickAt,
    lastTriggerAt,
    lastRunId,
    lastRunStartedAt,
    lastRunFinishedAt,
    lastRunStatus,
    lastRunError,
    lastSuccessAt,
    consecutiveFailures,
  };
}

/**
 * The default stale window for a schedule: STALE_INTERVALS times the longest
 * gap between its next few runs (so a weekday-only schedule is not called
 * stale over a weekend). 3 hours if the schedule cannot be read.
 */
export function defaultStaleMs(schedule, timezone) {
  try {
    const expr = cronParser.parseExpression(schedule, timezone ? { tz: timezone } : undefined);
    let prev = expr.next().toDate().getTime();
    let longest = 0;
    for (let i = 0; i < 24; i += 1) {
      const next = expr.next().toDate().getTime();
      longest = Math.max(longest, next - prev);
      prev = next;
    }
    return longest > 0 ? longest * STALE_INTERVALS : FALLBACK_STALE_MS;
  } catch {
    return FALLBACK_STALE_MS;
  }
}

/**
 * The stale window in force. staleMs above 0 is used as given; 0 (or unset)
 * means the default from the schedule; below 0 turns the stale check off.
 */
export function resolveStaleMs(staleMs, schedule, timezone) {
  const n = Number(staleMs);
  if (Number.isFinite(n) && n > 0) return n;
  if (Number.isFinite(n) && n < 0) return 0;
  return defaultStaleMs(schedule, timezone);
}

function resolveFailureThreshold(value) {
  const n = Number(value);
  if (value == null || value === '' || !Number.isFinite(n)) return DEFAULT_FAILURE_THRESHOLD;
  return Math.max(0, Math.floor(n));
}

/**
 * Cron health, as /cron/health and the dashboard show it.
 *
 *  - 'disabled' — the schedule is off (always healthy).
 *  - 'error'    — the schedule is on but no job is running.
 *  - 'failing'  — the last `failureThreshold` runs all failed (0 = check off).
 *  - 'stale'    — no successful run within the stale window, counted from the
 *                 last success, or from when the scheduler started if none yet.
 *  - 'ok'       — otherwise. A single failed run stays 'ok'.
 */
export function getCronHealth({ enabled, schedule, timezone, staleMs = 0, failureThreshold } = {}) {
  if (!enabled) {
    return { status: 'disabled', enabled: false, reason: null };
  }

  const state = getCronState();
  const now = Date.now();
  const ageMs = state.startedAt ? now - state.startedAt : null;
  const lastRunAgeMs = state.lastRunFinishedAt ? now - state.lastRunFinishedAt : null;
  const staleWindowMs = resolveStaleMs(staleMs, schedule, timezone);
  const threshold = resolveFailureThreshold(failureThreshold);

  let status = 'ok';
  const problems = [];

  if (!state.jobRunning) {
    status = 'error';
    problems.push('cron job is not running');
  }

  if (threshold > 0 && state.consecutiveFailures >= threshold) {
    if (status === 'ok') status = 'failing';
    problems.push(`the last ${state.consecutiveFailures} scheduled runs failed`);
  }

  if (staleWindowMs > 0) {
    const since = state.lastSuccessAt || state.startedAt;
    if (since && now - since > staleWindowMs) {
      if (status === 'ok') status = 'stale';
      problems.push(state.lastSuccessAt
        ? `no successful run within the stale window (${staleWindowMs}ms)`
        : `no successful run since the scheduler started, beyond the stale window (${staleWindowMs}ms)`);
    }
  }

  return {
    status,
    reason: problems[0] || null,
    enabled: true,
    schedule,
    timezone: timezone || null,
    lastSuccessAt: state.lastSuccessAt,
    consecutiveFailures: state.consecutiveFailures,
    staleWindowMs,
    failureThreshold: threshold,
    problems,
    state: {
      ...state,
      ageMs,
      lastRunAgeMs,
    },
  };
}

/**
 * The part of cron health safe for the unauthenticated /cron/health: status,
 * reason and timings only. Run errors and ids stay on the signed-in pages.
 */
export function publicCronHealth(health) {
  if (!health) return { status: 'unknown' };
  const { state, ...rest } = health;
  if (!state) return rest;
  return {
    ...rest,
    state: {
      jobRunning: state.jobRunning,
      startedAt: state.startedAt,
      lastTickAt: state.lastTickAt,
      lastRunStartedAt: state.lastRunStartedAt,
      lastRunFinishedAt: state.lastRunFinishedAt,
      lastRunStatus: state.lastRunStatus,
    },
  };
}
