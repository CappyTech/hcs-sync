import { describe, it, expect } from 'vitest';
import { labelFor, countRows, statusBadge, formatDuration, summariseRun, splitCountKey } from '../src/server/labels.js';

describe('labelFor', () => {
  it('turns camelCase collection names into plain words', () => {
    expect(labelFor('customers')).toBe('Customers');
    expect(labelFor('bankTransactions')).toBe('Bank transactions');
    expect(labelFor('purchaseOrders')).toBe('Purchase orders');
  });

  it('names sub-tallies after their collection', () => {
    expect(labelFor('customersSoftDeleted')).toBe('Customers removed');
    expect(labelFor('bankTransactionsFetched')).toBe('Bank transactions fetched');
    expect(labelFor('invoicesTotal')).toBe('Invoices total');
  });

  it('keeps VAT in capitals', () => {
    expect(labelFor('vatReturns')).toBe('VAT returns');
    expect(labelFor('vatRates')).toBe('VAT rates');
  });
});

describe('splitCountKey', () => {
  it('does not split a bare suffix', () => {
    expect(splitCountKey('Total')).toEqual({ base: 'Total', suffix: null });
  });
});

describe('countRows', () => {
  it('folds removed and fetched tallies into their collection row', () => {
    const rows = countRows({ customers: 10, customersSoftDeleted: 2, bankTransactions: 5, bankTransactionsFetched: 7 });
    expect(rows).toEqual([
      { key: 'bankTransactions', label: 'Bank transactions', count: 5, removed: null, fetched: 7 },
      { key: 'customers', label: 'Customers', count: 10, removed: 2, fetched: null },
    ]);
  });

  it('keeps a sub-tally whose collection is missing as its own row', () => {
    const rows = countRows({ quotesSoftDeleted: 3 });
    expect(rows).toEqual([{ key: 'quotesSoftDeleted', label: 'Quotes removed', count: 3, removed: null, fetched: null }]);
  });

  it('returns no rows for no counts', () => {
    expect(countRows(null)).toEqual([]);
  });
});

describe('statusBadge', () => {
  it('maps run statuses, health and log levels to a tone', () => {
    expect(statusBadge('finished')).toEqual({ label: 'Finished', tone: 'ok' });
    expect(statusBadge('failed').tone).toBe('bad');
    expect(statusBadge('stale').tone).toBe('warn');
    expect(statusBadge('disabled').label).toBe('Off');
    expect(statusBadge('something')).toEqual({ label: 'Something', tone: 'muted' });
    expect(statusBadge(undefined).label).toBe('Unknown');
  });
});

describe('formatDuration', () => {
  it('formats seconds, minutes and hours', () => {
    expect(formatDuration(0 + 1, 45_001)).toBe('45s');
    expect(formatDuration(1, 125_001)).toBe('2m 05s');
    expect(formatDuration(1, 3_900_001)).toBe('1h 05m');
  });

  it('is empty when a time is missing or backwards', () => {
    expect(formatDuration(null, 5)).toBe('');
    expect(formatDuration(10, 5)).toBe('');
  });
});

describe('summariseRun', () => {
  it('lists what each collection gained or changed, capped', () => {
    const run = {
      changes: [
        { entityType: 'metric', entityId: 'invoices', meta: { upserted: 2, modified: 0 } },
        { entityType: 'metric', entityId: 'bankTransactions', meta: { upserted: 0, modified: 4 } },
        { entityType: 'metric', entityId: 'customers', meta: {} },
        { entityType: 'metric', entityId: 'quotes', meta: { upserted: 1, modified: 1 } },
      ],
    };
    expect(summariseRun(run)).toEqual({
      parts: ['Invoices: 2 added', 'Bank transactions: 4 changed', 'Customers: count changed'],
      more: 1,
    });
  });

  it('is empty for a run with no changes', () => {
    expect(summariseRun({ changes: [] })).toEqual({ parts: [], more: 0 });
    expect(summariseRun({})).toEqual({ parts: [], more: 0 });
  });
});
