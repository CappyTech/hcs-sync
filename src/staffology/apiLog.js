import mongoose from 'mongoose';
import logger from '../util/logger.js';

/**
 * Staffology API log: one document per HTTP attempt hcs-sync makes to
 * Staffology (retries are separate rows), kept in the Staffology database so
 * hcs-app can show it beside its own calls (hcs-app 6.173.0+, which only reads
 * this collection).
 *
 * Only the request line and outcome are kept — method, path, query, status,
 * timing and the error message. Never the response body (payroll data) or the
 * API key. Rows expire after STAFFOLOGY_API_LOG_DAYS (default 30) via a TTL index.
 *
 * Writes are buffered and best-effort: a log write that fails is warned about
 * and dropped, never failing the sync.
 */
export const API_LOG_COLLECTION = 'staffologyapilogs';
export const API_LOG_SOURCE = 'hcs-sync';

export function apiLogTtlDays(env = process.env) {
  const n = Number(env.STAFFOLOGY_API_LOG_DAYS ?? 30);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 30;
}

const cache = new WeakMap();

export function apiLogModel(conn) {
  if (cache.has(conn)) return cache.get(conn);
  const schema = new mongoose.Schema({
    at: { type: Date, required: true },
    source: { type: String, default: API_LOG_SOURCE },
    runId: String,
    requestedBy: String,
    method: String,
    path: String,
    query: String,
    status: Number,
    ok: Boolean,
    durationMs: Number,
    attempt: Number,
    retrying: Boolean,
    error: String,
  }, { collection: API_LOG_COLLECTION, versionKey: false });
  schema.index({ at: 1 }, { expireAfterSeconds: apiLogTtlDays() * 86400 });
  schema.index({ runId: 1, at: 1 });
  const model = conn.models.staffologyapilog || conn.model('staffologyapilog', schema);
  cache.set(conn, model);
  return model;
}

/** Query params as a short, stable string (pageNum=0&pageSize=100). */
export function formatQuery(params) {
  if (!params || typeof params !== 'object') return '';
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

/**
 * A buffered recorder for one run. `record` is the client's onRequest hook.
 * @param {{ model?: { insertMany: Function }, runId?: string, requestedBy?: string, batchSize?: number }} opts
 */
export function createApiLogRecorder({ model, runId, requestedBy, batchSize = 100 } = {}) {
  let buffer = [];
  let pending = Promise.resolve();
  let written = 0;
  let dropped = 0;

  const flush = () => {
    if (!model || !buffer.length) return pending;
    const docs = buffer;
    buffer = [];
    pending = pending.then(async () => {
      try {
        await model.insertMany(docs, { ordered: false });
        written += docs.length;
      } catch (err) {
        dropped += docs.length;
        logger.warn({ err: err?.message, rows: docs.length }, 'Staffology API log write failed');
      }
    });
    return pending;
  };

  const record = (entry) => {
    if (!model) return;
    buffer.push({
      at: entry.at || new Date(),
      source: API_LOG_SOURCE,
      runId,
      requestedBy,
      method: entry.method || 'GET',
      path: entry.path,
      query: formatQuery(entry.params),
      status: entry.status ?? null,
      ok: Boolean(entry.ok),
      durationMs: entry.durationMs ?? null,
      attempt: entry.attempt ?? 1,
      retrying: Boolean(entry.retrying),
      error: entry.error ? String(entry.error).slice(0, 500) : undefined,
    });
    if (buffer.length >= batchSize) flush();
  };

  return { record, flush, stats: () => ({ written, dropped, buffered: buffer.length }) };
}
