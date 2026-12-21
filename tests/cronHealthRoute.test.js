/**
 * /cron/health status codes, with the cron health itself stubbed: the health
 * rules are covered in cron.test.js, this checks what the route answers.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import supertest from 'supertest';

vi.mock('../src/util/logger.js', () => {
  const noop = vi.fn();
  return { default: { info: noop, warn: noop, error: noop, debug: noop, child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } };
});

let health = { status: 'ok' };
vi.mock('../src/server/syncController.js', () => ({
  isRunning: false, lastRun: null, lastCounts: null, lastError: null, logs: [],
  dedupRunning: false, lastDedupResult: null,
  getEffectiveCronConfig: () => ({}),
  currentCronHealth: () => health,
  computeNextCronRunAtMs: () => null,
  triggerSync: vi.fn(),
  runDashboardDedup: vi.fn(),
}));
vi.mock('../src/staffology/controller.js', () => ({
  state: {}, isStaffologyConfigured: () => false, triggerStaffologySync: vi.fn(),
}));

const { default: router } = await import('../src/server/routes/dashboard.js');
const app = express().use(router);

const base = {
  enabled: true, schedule: '0 * * * *', timezone: 'UTC', reason: null,
  lastSuccessAt: 1, consecutiveFailures: 0, staleWindowMs: 10_800_000, failureThreshold: 3, problems: [],
  state: { jobRunning: true, lastRunStatus: 'failed', lastRunError: 'secret detail', lastRunId: 'run-1' },
};

describe('GET /cron/health', () => {
  beforeEach(() => { health = { ...base, status: 'ok' }; });

  it('answers 200 when healthy', async () => {
    const res = await supertest(app).get('/cron/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', consecutiveFailures: 0, lastSuccessAt: 1 });
  });

  it('answers 503 when failing or stale, with the reason', async () => {
    health = { ...base, status: 'failing', consecutiveFailures: 3, reason: 'the last 3 scheduled runs failed' };
    let res = await supertest(app).get('/cron/health');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ status: 'failing', reason: 'the last 3 scheduled runs failed', consecutiveFailures: 3 });

    health = { ...base, status: 'stale', reason: 'no successful run within the stale window' };
    res = await supertest(app).get('/cron/health');
    expect(res.status).toBe(503);
  });

  it('answers 200 when cron is disabled', async () => {
    health = { status: 'disabled', enabled: false, reason: null };
    const res = await supertest(app).get('/cron/health');
    expect(res.status).toBe(200);
  });

  it('never shows the run error or run id', async () => {
    const res = await supertest(app).get('/cron/health');
    expect(JSON.stringify(res.body)).not.toContain('secret detail');
    expect(JSON.stringify(res.body)).not.toContain('run-1');
  });

  it('keeps /health at 200 whatever the cron state', async () => {
    health = { ...base, status: 'failing' };
    const res = await supertest(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  it('never shows the run error or run id on /health either', async () => {
    const res = await supertest(app).get('/health');
    expect(JSON.stringify(res.body)).not.toContain('secret detail');
    expect(JSON.stringify(res.body)).not.toContain('run-1');
  });
});
