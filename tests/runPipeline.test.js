/**
 * End-to-end tests for run(): a fake KashFlow client feeds the real sync engine,
 * and every Mongo write is captured instead of sent.
 *
 * These pin the observable contract of a run — which documents are written,
 * under which filter, with which payload, and what the run reports back — so
 * the orchestration can be restructured without silently changing it.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import mongoose from 'mongoose';

vi.mock('../src/util/logger.js', () => {
  const noop = vi.fn();
  return { default: { info: noop, warn: noop, error: noop, debug: noop, trace: noop, child: () => ({ info: noop, warn: noop, error: noop, debug: noop }) } };
});
vi.mock('../src/kashflow/client.js', () => ({ default: vi.fn() }));
vi.mock('../src/server/progress.js', () => ({
  default: { setStage: vi.fn(), setItemTotal: vi.fn(), setItemDone: vi.fn(), incItem: vi.fn() },
}));
vi.mock('../src/db/mongoose.js', () => ({
  isMongooseEnabled: vi.fn(() => true),
  connectMongoose: vi.fn(),
}));
vi.mock('../src/db/mongo.js', () => ({ ensureKashflowIndexes: vi.fn() }));
vi.mock('dotenv', () => ({ default: { config: () => ({}) }, config: () => ({}) }));

import createClient from '../src/kashflow/client.js';
import models from '../src/server/models/kashflow.js';
import run from '../src/sync/run.js';

// ── Fake KashFlow ────────────────────────────────────────────────────────────

const byKey = (map) => async (key) => {
  const v = map[key];
  if (v instanceof Error) throw v;
  return v === undefined ? null : structuredClone(v);
};
const list = (rows) => async () => structuredClone(rows);
const fail = (message) => async () => { throw new Error(message); };

function fakeKashflow() {
  return {
    customers: {
      list: list([{ Code: 'C1' }]),
      listAll: list([{ Code: 'C1', Id: 1 }, { Code: 'C2', Id: 2 }, { Code: '', Id: 3 }]),
      get: byKey({ C1: { Id: 1, Code: 'C1', Name: 'One' }, C2: { Id: 2, Code: 'C2', Name: 'Two' } }),
    },
    suppliers: {
      listAll: list([{ Code: 'S1', Id: 11 }]),
      get: byKey({ S1: { Id: 11, Code: 'S1', Name: 'Sup' } }),
    },
    projects: {
      listAll: list([{ Number: 100 }, { Number: 101 }, { Number: 102 }]),
      // Listed per customer too; 100 appears in both and is counted once.
      listAllForCustomer: async (code) => (code === 'C1' ? [{ Number: 100, CustomerCode: 'C1' }] : []),
      // 101 has no Id (keyed on Number); 102 comes back empty.
      get: byKey({ 100: { Id: 500, Number: 100 }, 101: { Number: 101, Name: 'No Id' } }),
    },
    nominals: { list: list([{ Id: 7, Code: '4000' }, { Code: '5000' }, { Name: 'no key' }]) },
    vatRates: { list: list([{ VATId: 1, VATRate: '20' }, { VATId: 2, VATRate: 'abc' }, { VATRate: '5' }]) },
    bankAccounts: { list: list([{ Id: 1001 }, { Id: 1002 }, { Id: 1003 }]) },
    bankTransactions: {
      listAll: byKey({
        // Id 9 is an internal transfer: returned by both feeds.
        1001: [{ Id: 9, AccountId: 1, PaidIn: 10 }, { Id: 10, PaidOut: 3 }],
        1002: [{ Id: 9, AccountId: 1, PaidOut: 10 }],
        1003: new Error('timeout'),
      }),
    },
    bankReconciliations: {
      listAll: byKey({ 1001: [{ Id: 1, EndBalance: 5 }, { Id: null }], 1002: [], 1003: new Error('timeout') }),
    },
    journals: { listAll: list([{ Id: 1, Number: 1 }]) },
    products: { listAll: list([{ Code: 'P1' }]) },
    purchaseOrders: { listAll: list([{ Number: 5 }]) },
    quoteCategories: { list: list([{ Number: 1 }]) },
    purchaseOrderCategories: { list: list([{ Number: 2 }]) },
    currencies: { list: fail('currencies down') },
    countries: { list: list([{ Code: 'GB' }]) },
    accountingPeriods: { list: list([{ Id: 1 }]) },
    vatReturns: { list: list([{ Id: 3 }]) },
    // Two lists; Id 1 appears in both, so the key must be (Type, Id).
    paymentMethods: { list: byKey({ invoice: [{ Id: 1, Name: 'BACS' }, { Id: 2, Name: 'Cheque' }], purchase: [{ Id: 1, Name: 'BACS' }] }) },
    invoices: {
      listAll: async ({ customerCode }) => structuredClone({
        C1: [{ Id: 201, Number: 1 }, { Id: 202, Number: 2 }, { Number: 3 }],
        C2: [{ Id: 203 }],
      }[customerCode] || []),
      get: byKey({ 1: { Id: 201, Number: 1, LineItems: [] }, 2: new Error('detail failed') }),
    },
    // KashFlow's quote list rows and details carry no Id (Nov 2026), so
    // quotes key on Number. C2 lists a row with no Number either: it cannot be
    // fetched or accounted for, so C2 is not swept.
    quotes: {
      listAll: async ({ customerCode }) => structuredClone({
        C1: [
          { Number: 51762, Date: '2026-11-01', CustomerCode: 'C1', CustomerId: 1, CustomerName: 'One', NetAmount: 3274.4 },
          { Number: 51763, CustomerCode: 'C1' },
        ],
        C2: [{ CustomerCode: 'C2', CustomerName: 'Two' }],
      }[customerCode] || []),
      get: byKey({
        51762: { Number: 51762, CustomerCode: 'C1', NetAmount: 3274.4, GrossAmount: 3929.28 },
        51763: { Number: 51763, CustomerCode: 'C1' },
      }),
    },
    purchases: {
      listAll: async ({ supplierCode }) => (supplierCode === 'S1' ? [{ Id: 401, Number: 1 }, { Id: 402, Number: 2 }] : []),
      get: byKey({
        1: { Id: 401, Number: 1, SupplierCode: 's1', LineItems: [{ Description: 'x' }] },
        2: { Id: 402, Number: 2, SupplierId: null, SupplierCode: 'S1', LineItems: [] },
      }),
    },
    // Freshness yardstick. Quotes are current, invoices are 20 behind,
    // projects come back as an object, and purchases cannot be read.
    nextAvailable: {
      get: async (kind) => {
        if (kind === 'purchase') throw new Error('next purchase down');
        return { quote: 51764, invoice: 23, project: { Number: 103 } }[kind];
      },
    },
  };
}

// Highest stored live Number per model, as the freshness check's findOne sees it.
const STORED_HIGHEST = { Quote: 51763, Invoice: 2, Project: 102, Purchase: 2 };

// ── Captured Mongo ───────────────────────────────────────────────────────────

const writes = [];
const auditEntries = [];
const sweeps = [];
const findOneFilters = [];

function captureWrites() {
  for (const [name, model] of Object.entries(models)) {
    if (!model) continue;
    vi.spyOn(model.collection, 'bulkWrite').mockImplementation(async (ops) => {
      for (const op of ops) {
        const { filter, update } = op.updateOne;
        writes.push({
          model: name,
          filter,
          rawSet: { ...update._rawSet, ...(update._rawSet.detailSyncedAt ? { detailSyncedAt: 'DATE' } : {}) },
          detailSyncedAt: Boolean(update[0].$set.detailSyncedAt),
        });
      }
      return {
        upsertedCount: ops.length, matchedCount: 0, modifiedCount: 0,
        upsertedIds: Object.fromEntries(ops.map((_, i) => [String(i), `oid-${i}`])),
      };
    });
    vi.spyOn(model, 'find').mockReturnValue({ lean: async () => [] });
    vi.spyOn(model, 'updateMany').mockImplementation(async (filter) => {
      sweeps.push({ model: name, filter });
      return { modifiedCount: 0 };
    });
    vi.spyOn(model, 'countDocuments').mockResolvedValue(3);
    vi.spyOn(model, 'findOne').mockImplementation((filter) => {
      findOneFilters.push({ model: name, filter });
      const chain = {
        sort: () => chain,
        select: () => chain,
        lean: async () => (STORED_HIGHEST[name] == null ? null : { Number: STORED_HIGHEST[name] }),
      };
      return chain;
    });
    // C9 is a customer KashFlow no longer lists: its quotes are orphaned.
    vi.spyOn(model, 'distinct').mockResolvedValue(name === 'Quote' ? ['C1', 'c1 ', 'C9', ''] : ['C1']);
  }
  mongoose.connection.db = {
    collection: () => ({ insertMany: async (docs) => { auditEntries.push(...docs); } }),
  };
}

const sortKey = (w) => `${w.model}|${JSON.stringify(w.filter)}`;
const writesFor = (model) => writes.filter((w) => w.model === model).sort((a, b) => sortKey(a).localeCompare(sortKey(b)));

let result;
beforeAll(async () => {
  captureWrites();
  createClient.mockResolvedValue(fakeKashflow());
  result = await run({ runId: 'run-1' });
});

// ── Tests ────────────────────────────────────────────────────────────────────

describe('run() end to end', () => {
  it('reports counts, carrying the stored bank-transaction count', () => {
    expect(result.counts).toEqual({
      customers: 3, customersSoftDeleted: 0, suppliers: 1, suppliersSoftDeleted: 0, projects: 3, projectsSoftDeleted: 0, nominals: 3, vatRates: 3, bankAccounts: 3,
      bankTransactions: 3, bankTransactionsFetched: 3, bankTransactionsSoftDeleted: 0,
      bankReconciliations: 1,
      journals: 1, products: 1, purchaseOrders: 1, quoteCategories: 1, purchaseOrderCategories: 1,
      currencies: 0, countries: 1, accountingPeriods: 1, vatReturns: 1, paymentMethods: 3,
      invoices: 4, invoicesSoftDeleted: 0, quotes: 3, quotesSoftDeleted: 0, purchases: 2, purchasesSoftDeleted: 0,
    });
  });

  it('records the failed optional list and the unreadable bank account', () => {
    expect(result.failedFetches).toEqual(['currencies']);
    expect(result.partial.bankTransactions).toEqual([{ accountId: 1003, message: 'timeout' }]);
  });

  it('checks stored Numbers against KashFlow next free numbers, ignoring soft-deleted docs', () => {
    expect(result.freshness.threshold).toBe(5);
    expect(result.freshness.checks).toEqual([
      { kind: 'quote', collection: 'quotes', highestStored: 51763, nextAvailable: 51764, gap: 0, stale: false },
      { kind: 'invoice', collection: 'invoices', highestStored: 2, nextAvailable: 23, gap: 20, stale: true },
      { kind: 'project', collection: 'projects', highestStored: 102, nextAvailable: 103, gap: 0, stale: false },
    ]);
    expect(result.freshness.stale.map((c) => c.collection)).toEqual(['invoices']);
    // A failed nextAvailable read is recorded, not thrown.
    expect(result.freshness.unreadable).toEqual([
      { kind: 'purchase', collection: 'purchases', message: 'next purchase down' },
    ]);
    expect(findOneFilters.length).toBeGreaterThan(0);
    expect(findOneFilters.every((f) => f.filter.deletedAt === null)).toBe(true);
  });

  it('writes customer and supplier details keyed on Id, skipping blank codes', () => {
    expect(writesFor('Customer').map((w) => w.filter)).toEqual([{ Id: 1 }, { Id: 2 }]);
    expect(writesFor('Customer')[0].rawSet).toMatchObject({ Id: 1, Code: 'C1', Name: 'One' });
    expect(writesFor('Supplier').map((w) => w.filter)).toEqual([{ Id: 11 }]);
  });

  it('keys projects on Id, falling back to Number, and skips empty details', () => {
    expect(writesFor('Project').map((w) => w.filter)).toEqual([{ Id: 500 }, { Number: 101 }]);
  });

  it('writes list-only entities with the first key present', () => {
    expect(writesFor('Journal').map((w) => w.filter)).toEqual([{ Id: 1 }]);
    expect(writesFor('Product').map((w) => w.filter)).toEqual([{ Code: 'P1' }]);
    expect(writesFor('PurchaseOrder').map((w) => w.filter)).toEqual([{ Number: 5 }]);
    expect(writesFor('Country').map((w) => w.filter)).toEqual([{ Code: 'GB' }]);
    expect(writesFor('Currency')).toEqual([]);
  });

  it('keys payment methods on (Type, Id) and tags each row with its list', () => {
    const pm = writesFor('PaymentMethod');
    expect(pm.map((w) => w.filter)).toEqual([
      { Type: 'invoice', Id: 1 }, { Type: 'invoice', Id: 2 }, { Type: 'purchase', Id: 1 },
    ]);
    expect(pm.map((w) => w.rawSet.Type)).toEqual(['invoice', 'invoice', 'purchase']);
  });

  it('keys nominals on Id or Code and skips rows with neither', () => {
    expect(writesFor('Nominal').map((w) => w.filter)).toEqual([{ Code: '5000' }, { Id: 7 }]);
  });

  it('normalises VAT rates and skips rows without a VATId', () => {
    const rates = writesFor('VATRate');
    expect(rates.map((w) => w.filter)).toEqual([{ VATId: 1 }, { VATId: 2 }]);
    expect(rates[0].rawSet).toMatchObject({ VATRate: 20, Rate: 20, CountryCode: 'GB' });
    expect(rates[1].rawSet).toMatchObject({ VATRate: null, Rate: null });
  });

  it('keeps both halves of an internal transfer, scoped to the feed account', () => {
    // Transfer 9 carries KashFlow's own AccountId 1 in both feeds. Only the
    // feed account identifies the ledger line, so the row is stamped with it
    // and the upsert filter is scoped by it: without the stamp the hash
    // oscillates, without the scope the two halves merge.
    const txs = writesFor('BankTransaction');
    expect(txs.map((w) => w.filter)).toEqual([
      { AccountId: 1001, Id: 10 },
      { AccountId: 1001, Id: 9 },
      { AccountId: 1002, Id: 9 },
    ]);
    expect(txs.every((w) => w.rawSet.AccountId === w.filter.AccountId)).toBe(true);
  });

  it('sweeps bank transactions only for accounts whose fetch succeeded', () => {
    // Account 1003's fetch throws. Sweeping it anyway would read the failure as
    // "KashFlow deleted this account's whole history".
    const accounts = new Set(
      sweeps.filter((u) => u.model === 'BankTransaction').map((u) => u.filter.AccountId),
    );
    expect(accounts).toEqual(new Set([1001, 1002]));
    expect(sweeps.filter((u) => u.model === 'BankTransaction')).toContainEqual({
      model: 'BankTransaction',
      filter: expect.objectContaining({ AccountId: 1001, Id: { $nin: [9, 10], $ne: null }, deletedAt: null }),
    });
  });

  it('keys reconciliations on the account-scoped ReconKey', () => {
    const recons = writesFor('BankReconciliation');
    expect(recons.map((w) => w.filter)).toEqual([{ ReconKey: '1001:1' }]);
    expect(recons[0].rawSet).toMatchObject({ AccountId: 1001, EndBalance: 5 });
  });

  it('fetches document details by Number, keys them on Id and stamps detailSyncedAt', () => {
    // Invoice 202's detail fetch failed and 203 has no Number: neither is written.
    expect(writesFor('Invoice').map((w) => w.filter)).toEqual([{ Id: 201 }]);
    for (const model of ['Invoice', 'Quote', 'Purchase']) {
      for (const w of writesFor(model)) {
        expect(w.detailSyncedAt).toBe(true);
        expect(w.rawSet.detailSyncedAt).toBe('DATE');
      }
    }
    for (const model of ['Customer', 'Supplier', 'Project', 'Journal', 'BankTransaction']) {
      expect(writesFor(model).some((w) => w.detailSyncedAt)).toBe(false);
    }
  });

  it('keys quotes with no Id on Number', () => {
    const quotes = writesFor('Quote');
    expect(quotes.map((w) => w.filter)).toEqual([{ Number: 51762 }, { Number: 51763 }]);
    expect(quotes[0].rawSet).toMatchObject({ Number: 51762, CustomerCode: 'C1', GrossAmount: 3929.28 });
    expect(quotes[0].rawSet).not.toHaveProperty('Id');
    // Quotes wrongly soft-deleted while the sync skipped them come back live.
    expect(quotes.every((w) => w.rawSet.deletedAt === null)).toBe(true);
  });

  it('sweeps quotes by Number, only for customers whose rows were all keyed', () => {
    // C9 is a deleted customer, swept separately (see below).
    const filters = sweeps.filter((u) => u.model === 'Quote' && u.filter.CustomerCode !== 'C9').map((u) => u.filter);
    expect(filters.length).toBeGreaterThan(0);
    expect(filters.every((f) => f.CustomerCode === 'C1')).toBe(true);
    expect(filters).toContainEqual(expect.objectContaining({
      CustomerCode: 'C1', Number: { $nin: [51762, 51763], $ne: null }, deletedAt: null,
    }));
    expect(filters.some((f) => 'Id' in f)).toBe(false);
  });

  it('sweeps invoices by Number, only for customers whose rows all had a Number', () => {
    const filters = sweeps.filter((u) => u.model === 'Invoice').map((u) => u.filter);
    expect(filters.length).toBeGreaterThan(0);
    // C2 lists an invoice with no Number, so it cannot be accounted for.
    expect(filters.every((f) => f.CustomerCode === 'C1')).toBe(true);
    expect(filters).toContainEqual(expect.objectContaining({
      CustomerCode: 'C1', Number: { $nin: [1, 2, 3], $ne: null }, deletedAt: null,
    }));
  });

  it('sweeps projects per customer from the per-customer listing', () => {
    const filters = sweeps.filter((u) => u.model === 'Project').map((u) => u.filter);
    expect(filters).toContainEqual(expect.objectContaining({
      CustomerCode: 'C1', Number: { $nin: [100], $ne: null }, deletedAt: null,
    }));
    // C2 genuinely lists no projects, so its stored ones are all absent.
    expect(filters).toContainEqual(expect.objectContaining({
      CustomerCode: 'C2', Number: { $nin: [], $ne: null }, deletedAt: null,
    }));
    expect(filters.some((f) => !f.CustomerCode)).toBe(false);
  });

  it('sweeps stored customers KashFlow no longer lists, by Code over the whole collection', () => {
    const filters = sweeps.filter((u) => u.model === 'Customer').map((u) => u.filter);
    expect(filters).toContainEqual({
      Code: { $nin: ['C1', 'C2', ''], $ne: null }, deletedAt: null, missingSince: null,
    });
  });

  it('sweeps the documents of a customer KashFlow no longer lists', () => {
    const quoteFilters = sweeps.filter((u) => u.model === 'Quote').map((u) => u.filter);
    // C9 is gone: everything stored under it is absent. 'c1 ' is C1, padded.
    expect(quoteFilters).toContainEqual(expect.objectContaining({
      CustomerCode: 'C9', Number: { $nin: [], $ne: null }, deletedAt: null,
    }));
    expect(quoteFilters.some((f) => f.CustomerCode === 'c1 ')).toBe(false);
  });

  it('sweeps purchases by Number per supplier, and suppliers by Code over the whole collection', () => {
    const purchaseFilters = sweeps.filter((u) => u.model === 'Purchase').map((u) => u.filter);
    expect(purchaseFilters).toContainEqual(expect.objectContaining({
      SupplierCode: 'S1', Number: { $nin: [1, 2], $ne: null }, deletedAt: null,
    }));
    expect(purchaseFilters.some((f) => !f.SupplierCode || 'Id' in f)).toBe(false);
    expect(sweeps.filter((u) => u.model === 'Supplier').map((u) => u.filter)).toContainEqual({
      Code: { $nin: ['S1', ''], $ne: null }, deletedAt: null, missingSince: null,
    });
  });

  it('backfills a missing purchase SupplierId from the suppliers list', () => {
    const purchases = writesFor('Purchase');
    expect(purchases.map((w) => w.filter)).toEqual([{ Id: 401 }, { Id: 402 }]);
    expect(purchases[1].rawSet.SupplierId).toBe(11);
  });

  it('summarises Mongo writes per collection and captures upsert filters', () => {
    expect(Object.keys(result.mongo).sort()).toEqual([
      'accountingPeriods', 'bankAccounts', 'bankReconciliations', 'bankTransactions', 'countries',
      'customers', 'invoices', 'journals', 'nominals', 'paymentMethods', 'products', 'projects', 'purchaseOrderCategories',
      'purchaseOrders', 'purchases', 'quoteCategories', 'quotes', 'suppliers', 'vatRates', 'vatReturns',
    ]);
    expect(result.mongo.bankTransactions.upserted).toBe(3);
    // Accumulated across both accounts, not overwritten by the last one.
    expect(result.mongoUpserts.bankTransactions.filters).toHaveLength(3);
    // Both payment-method lists accumulate under one key too.
    expect(result.mongo.paymentMethods.upserted).toBe(3);
  });

  it('audits every write as a create under this run', () => {
    expect(auditEntries).toHaveLength(writes.length);
    expect(auditEntries.every((e) => e.action === 'create' && e.runId === 'run-1')).toBe(true);
  });
});
