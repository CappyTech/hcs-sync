import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// We import the real module since it has no external deps
describe('src/server/cron.js', () => {
  let cronMod;

  beforeEach(async () => {
    vi.resetModules();
    // Each test gets a clean import with fresh module-level state
    cronMod = await import('../src/server/cron.js');
    // Ensure any previous cron job is stopped
    cronMod.stopCron();
  });

  afterEach(() => {
    cronMod.stopCron();
  });

  describe('startCron()', () => {
    it('does nothing when enabled=false', () => {
      const result = cronMod.startCron({
        enabled: false,
        schedule: '* * * * *',
        timezone: 'UTC',
        triggerSync: vi.fn(),
      });
      expect(result).toBeUndefined();
      expect(cronMod.getCronState().jobRunning).toBe(false);
    });

    it('throws on invalid schedule', () => {
      expect(() =>
        cronMod.startCron({
          enabled: true,
          schedule: 'not-a-cron',
          timezone: 'UTC',
          triggerSync: vi.fn(),
        })
      ).toThrow(/Invalid CRON_SCHEDULE/);
    });

    it('starts a job with valid schedule', () => {
      const healthFn = cronMod.startCron({
        enabled: true,
        schedule: '0 * * * *',
        timezone: 'UTC',
        triggerSync: vi.fn(),
      });

      expect(cronMod.getCronState().jobRunning).toBe(true);
      expect(typeof healthFn).toBe('function');
    });

    it('is idempotent — does not create duplicate jobs', () => {
      const fn = vi.fn();
      cronMod.startCron({ enabled: true, schedule: '0 * * * *', timezone: 'UTC', triggerSync: fn });
      cronMod.startCron({ enabled: true, schedule: '0 * * * *', timezone: 'UTC', triggerSync: fn });
      // Still only one job running
      expect(cronMod.getCronState().jobRunning).toBe(true);
    });
  });

  describe('stopCron()', () => {
    it('stops a running job', () => {
      cronMod.startCron({
        enabled: true,
        schedule: '0 * * * *',
        timezone: 'UTC',
        triggerSync: vi.fn(),
      });
      expect(cronMod.getCronState().jobRunning).toBe(true);
      cronMod.stopCron();
      expect(cronMod.getCronState().jobRunning).toBe(false);
    });

    it('is safe to call when no job is running', () => {
      expect(() => cronMod.stopCron()).not.toThrow();
    });
  });

  describe('getCronState()', () => {
    it('returns state object with expected keys', () => {
      const state = cronMod.getCronState();
      expect(state).toHaveProperty('jobRunning');
      expect(state).toHaveProperty('startedAt');
      expect(state).toHaveProperty('lastTickAt');
      expect(state).toHaveProperty('lastTriggerAt');
      expect(state).toHaveProperty('lastRunId');
      expect(state).toHaveProperty('lastRunStatus');
    });
  });

  describe('getCronHealth()', () => {
    it('returns disabled status when not enabled', () => {
      const health = cronMod.getCronHealth({ enabled: false });
      expect(health.status).toBe('disabled');
      expect(health.enabled).toBe(false);
    });

    it('returns error when job is not running but should be', () => {
      // Don't start a job, but claim enabled
      const health = cronMod.getCronHealth({
        enabled: true,
        schedule: '0 * * * *',
        timezone: 'UTC',
      });
      expect(health.status).toBe('error');
    });

    it('returns ok when job is running', () => {
      cronMod.startCron({
        enabled: true,
        schedule: '0 * * * *',
        timezone: 'UTC',
        triggerSync: vi.fn(),
      });
      const health = cronMod.getCronHealth({
        enabled: true,
        schedule: '0 * * * *',
        timezone: 'UTC',
      });
      expect(health.status).toBe('ok');
      expect(health.enabled).toBe(true);
    });

    it('detects stale status when staleMs is exceeded', () => {
      // Start a cron and immediately check health with a very short staleMs
      // Since startedAt was just set, we need to trick it by using 0ms stale window
      // Actually staleMs=1 means 1ms — startedAt = Date.now() so (now - startedAt) could be >= 1ms
      cronMod.startCron({
        enabled: true,
        schedule: '0 * * * *',
        timezone: 'UTC',
        triggerSync: vi.fn(),
      });

      // Wait a tiny bit so the age exceeds 1ms
      const before = Date.now();
      while (Date.now() - before < 5) { /* spin */ }

      const health = cronMod.getCronHealth({
        enabled: true,
        schedule: '0 * * * *',
        timezone: 'UTC',
        staleMs: 1,
      });
      expect(health.status).toBe('stale');
      expect(health.problems).toEqual(expect.arrayContaining([
        expect.stringContaining('stale window'),
      ]));
    });

    it('includes schedule and timezone in health response', () => {
      cronMod.startCron({
        enabled: true,
        schedule: '*/5 * * * *',
        timezone: 'America/New_York',
        triggerSync: vi.fn(),
      });
      const health = cronMod.getCronHealth({
        enabled: true,
        schedule: '*/5 * * * *',
        timezone: 'America/New_York',
      });
      expect(health.schedule).toBe('*/5 * * * *');
      expect(health.timezone).toBe('America/New_York');
    });
  });

  describe('honest health', () => {
    const HOUR = 60 * 60 * 1000;
    const ok = () => vi.fn().mockResolvedValue({ started: true, runId: 'r', promise: Promise.resolve() });
    const fail = () => vi.fn().mockImplementation(async () => {
      const p = Promise.reject(new Error('boom'));
      p.catch(() => {});
      return { started: true, runId: 'r', promise: p };
    });
    const health = (extra = {}) => cronMod.getCronHealth({ enabled: true, schedule: '0 * * * *', timezone: 'UTC', ...extra });
    const start = () => cronMod.startCron({ enabled: true, schedule: '0 * * * *', timezone: 'UTC', triggerSync: vi.fn() });

    afterEach(() => vi.useRealTimers());

    it('defaults the stale window to 3x the schedule interval (3h for hourly)', () => {
      expect(cronMod.defaultStaleMs('0 * * * *', 'Europe/London')).toBe(3 * HOUR);
      expect(cronMod.defaultStaleMs('*/15 * * * *', 'UTC')).toBe(45 * 60 * 1000);
      expect(cronMod.defaultStaleMs('not a cron')).toBe(3 * HOUR);
      expect(cronMod.resolveStaleMs(0, '0 * * * *', 'UTC')).toBe(3 * HOUR);
      expect(cronMod.resolveStaleMs(undefined, '0 * * * *', 'UTC')).toBe(3 * HOUR);
      expect(cronMod.resolveStaleMs(60_000, '0 * * * *', 'UTC')).toBe(60_000);
      expect(cronMod.resolveStaleMs(-1, '0 * * * *', 'UTC')).toBe(0);
      expect(health().staleWindowMs).toBe(3 * HOUR);
    });

    it('is ok inside the default window and stale beyond it with no successful run', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-21T10:00:00Z'));
      start();
      vi.setSystemTime(new Date('2026-12-21T12:59:00Z'));
      expect(health().status).toBe('ok');
      vi.setSystemTime(new Date('2026-12-21T13:01:00Z'));
      const h = health();
      expect(h.status).toBe('stale');
      expect(h.reason).toMatch(/no successful run/);
      expect(h.lastSuccessAt).toBeNull();
    });

    it('counts the stale window from the last successful run', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-21T10:00:00Z'));
      start();
      vi.setSystemTime(new Date('2026-12-21T12:00:00Z'));
      await cronMod.runCronTick(ok());
      vi.setSystemTime(new Date('2026-12-21T14:30:00Z'));
      expect(health().status).toBe('ok');
      expect(health().lastSuccessAt).toBe(new Date('2026-12-21T12:00:00Z').getTime());
      vi.setSystemTime(new Date('2026-12-21T15:01:00Z'));
      expect(health().status).toBe('stale');
    });

    it('stays ok after one failed run', async () => {
      start();
      await cronMod.runCronTick(fail());
      const h = health();
      expect(h.status).toBe('ok');
      expect(h.consecutiveFailures).toBe(1);
    });

    it('turns failing after 3 failed runs in a row, and back after a success', async () => {
      start();
      const t = fail();
      await cronMod.runCronTick(t);
      await cronMod.runCronTick(t);
      expect(health().status).toBe('ok');
      await cronMod.runCronTick(t);
      const h = health();
      expect(h.status).toBe('failing');
      expect(h.consecutiveFailures).toBe(3);
      expect(h.reason).toMatch(/last 3 scheduled runs failed/);

      await cronMod.runCronTick(ok());
      expect(health().status).toBe('ok');
      expect(health().consecutiveFailures).toBe(0);
    });

    it('honours a custom failure threshold, and 0 turns the check off', async () => {
      start();
      const t = fail();
      await cronMod.runCronTick(t);
      await cronMod.runCronTick(t);
      expect(health({ failureThreshold: 2 }).status).toBe('failing');
      await cronMod.runCronTick(t);
      expect(health({ failureThreshold: 0 }).status).toBe('ok');
    });

    it('does not count a skipped tick as a failure', async () => {
      start();
      await cronMod.runCronTick(vi.fn().mockResolvedValue({ started: false, reason: 'already-running' }));
      expect(health().consecutiveFailures).toBe(0);
    });

    it('keeps run errors out of the public health body', async () => {
      start();
      await cronMod.runCronTick(fail());
      const pub = cronMod.publicCronHealth(health());
      expect(JSON.stringify(pub)).not.toContain('boom');
      expect(pub).toMatchObject({ status: 'ok', consecutiveFailures: 1 });
      expect(pub).toHaveProperty('lastSuccessAt');
      expect(pub).toHaveProperty('reason');
    });

    it('is disabled (healthy) when cron is off', () => {
      expect(cronMod.getCronHealth({ enabled: false }).status).toBe('disabled');
    });
  });

  // ── Tick execution tests (using real cron with per-second schedule) ────

  describe('tick execution', () => {
    it('calls triggerSync on cron tick', async () => {
      const triggerSync = vi.fn().mockResolvedValue({
        started: true,
        runId: 'cron-run-1',
        promise: Promise.resolve(),
      });

      cronMod.startCron({
        enabled: true,
        schedule: '* * * * * *', // every second
        timezone: 'UTC',
        triggerSync,
      });

      // Wait for the tick to fire (up to 2 seconds)
      await vi.waitFor(() => {
        expect(triggerSync).toHaveBeenCalledWith({ requestedBy: 'cron' });
      }, { timeout: 3000 });
    });

    it('tracks lastRunStatus=finished on successful sync', async () => {
      const triggerSync = vi.fn().mockResolvedValue({
        started: true,
        runId: 'run-ok',
        promise: Promise.resolve(),
      });

      cronMod.startCron({
        enabled: true,
        schedule: '* * * * * *',
        timezone: 'UTC',
        triggerSync,
      });

      await vi.waitFor(() => {
        expect(cronMod.getCronState().lastRunStatus).toBe('finished');
      }, { timeout: 3000 });

      expect(cronMod.getCronState().lastRunId).toBe('run-ok');
    });

    it('tracks lastRunStatus=failed on sync error', async () => {
      const failPromise = Promise.reject(new Error('sync boom'));
      failPromise.catch(() => {}); // prevent unhandled rejection warning
      const triggerSync = vi.fn().mockResolvedValue({
        started: true,
        runId: 'run-fail',
        promise: failPromise,
      });

      cronMod.startCron({
        enabled: true,
        schedule: '* * * * * *',
        timezone: 'UTC',
        triggerSync,
      });

      await vi.waitFor(() => {
        expect(cronMod.getCronState().lastRunStatus).toBe('failed');
      }, { timeout: 3000 });

      expect(cronMod.getCronState().lastRunError).toBe('sync boom');
    });

    it('tracks lastRunStatus=skipped when triggerSync reports not started', async () => {
      const triggerSync = vi.fn().mockResolvedValue({
        started: false,
        reason: 'already-running',
      });

      cronMod.startCron({
        enabled: true,
        schedule: '* * * * * *',
        timezone: 'UTC',
        triggerSync,
      });

      await vi.waitFor(() => {
        expect(cronMod.getCronState().lastRunStatus).toBe('already-running');
      }, { timeout: 3000 });
    });
  });
});
