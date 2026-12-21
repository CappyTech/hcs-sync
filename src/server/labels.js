/**
 * Plain-English labels for the internal names the dashboard shows: count keys
 * ('customersSoftDeleted'), Mongo summary keys ('bankTransactions') and run
 * statuses. Templates get these as res.locals helpers (middleware/locals.js).
 */

// Sub-tallies that ride along in `counts` next to the collection they belong to.
// Order matters: the longest suffix is tried first.
const SUFFIXES = [
  ['SoftDeleted', 'removed'],
  ['Fetched', 'fetched'],
  ['Total', 'total'],
];

// Names where splitting camelCase alone reads badly.
const OVERRIDES = {
  vatRates: 'VAT rates',
  vatReturns: 'VAT returns',
  vatrates: 'VAT rates',
  uuid: 'UUID',
};

function words(name) {
  if (OVERRIDES[name]) return OVERRIDES[name];
  const spaced = String(name)
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .trim()
    .toLowerCase();
  return spaced.replace(/\bvat\b/g, 'VAT').replace(/\buuids?\b/g, (m) => m.toUpperCase());
}

function capitalise(text) {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

/**
 * Split a count key into its collection and the sub-tally it carries, if any.
 * 'customersSoftDeleted' → { base: 'customers', suffix: 'removed' }.
 */
export function splitCountKey(key) {
  const name = String(key || '');
  for (const [suffix, word] of SUFFIXES) {
    if (name.length > suffix.length && name.endsWith(suffix)) {
      return { base: name.slice(0, -suffix.length), suffix: word };
    }
  }
  return { base: name, suffix: null };
}

/** 'bankTransactions' → 'Bank transactions'; 'customersSoftDeleted' → 'Customers removed'. */
export function labelFor(key) {
  const { base, suffix } = splitCountKey(key);
  const label = capitalise(words(base));
  return suffix ? `${label} ${suffix}` : label;
}

/**
 * Group a run's flat counts object into one row per collection, with its
 * sub-tallies alongside: [{ key, label, count, removed, fetched }]. Keys with
 * no matching collection still get a row of their own, so nothing is hidden.
 */
export function countRows(counts) {
  if (!counts || typeof counts !== 'object') return [];
  const rows = new Map();
  const extras = [];
  for (const [key, value] of Object.entries(counts)) {
    const { base, suffix } = splitCountKey(key);
    if (suffix && Object.prototype.hasOwnProperty.call(counts, base)) {
      extras.push({ base, suffix, value });
      continue;
    }
    rows.set(key, { key, label: labelFor(key), count: value, removed: null, fetched: null });
  }
  for (const { base, suffix, value } of extras) {
    const row = rows.get(base);
    if (suffix === 'removed') row.removed = value;
    else if (suffix === 'fetched') row.fetched = value;
    else rows.set(`${base}:${suffix}`, { key: `${base}:${suffix}`, label: labelFor(`${base}Total`), count: value, removed: null, fetched: null });
  }
  return [...rows.values()].sort((a, b) => a.label.localeCompare(b.label));
}

const STATUS = {
  finished: { label: 'Finished', tone: 'ok' },
  success: { label: 'Success', tone: 'ok' },
  ok: { label: 'Healthy', tone: 'ok' },
  running: { label: 'Running', tone: 'info' },
  idle: { label: 'Idle', tone: 'muted' },
  disabled: { label: 'Off', tone: 'muted' },
  interrupted: { label: 'Interrupted', tone: 'warn' },
  stale: { label: 'Stale', tone: 'warn' },
  failing: { label: 'Failing', tone: 'bad' },
  warn: { label: 'Warning', tone: 'warn' },
  failed: { label: 'Failed', tone: 'bad' },
  error: { label: 'Error', tone: 'bad' },
  info: { label: 'Info', tone: 'muted' },
  debug: { label: 'Debug', tone: 'muted' },
};

/** A run status, cron health or log level → { label, tone } for a badge. */
export function statusBadge(status) {
  const key = String(status || '').toLowerCase();
  return STATUS[key] || { label: capitalise(key || 'unknown'), tone: 'muted' };
}

/** Milliseconds between two times as '2m 05s' / '45s'; '' when either is missing. */
export function formatDuration(startMs, endMs) {
  const start = Number(new Date(startMs));
  const end = Number(new Date(endMs));
  if (!startMs || !endMs || !Number.isFinite(start) || !Number.isFinite(end) || end < start) return '';
  const total = Math.round((end - start) / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

/**
 * One line on what a run changed, from the 'metric' changes the sync records
 * (see syncController). Returns { parts: ['Invoices: 2 added', …], more }.
 */
export function summariseRun(run, limit = 3) {
  const changes = Array.isArray(run?.changes) ? run.changes : [];
  const metrics = changes.filter((c) => c?.entityType === 'metric');
  const parts = metrics.map((c) => {
    const bits = [];
    const added = Number(c?.meta?.upserted) || 0;
    const modified = Number(c?.meta?.modified) || 0;
    if (added) bits.push(`${added} added`);
    if (modified) bits.push(`${modified} changed`);
    if (!bits.length) bits.push('count changed');
    return `${labelFor(c.entityId)}: ${bits.join(', ')}`;
  });
  const others = changes.length - metrics.length;
  if (others > 0) parts.push(`${others} record change${others === 1 ? '' : 's'}`);
  return { parts: parts.slice(0, limit), more: Math.max(0, parts.length - limit) };
}
