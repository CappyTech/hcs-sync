import mongoose from 'mongoose';
import schemas from '@cappytech/hcs-schemas';

/**
 * KashFlow REST models – built from @cappytech/hcs-schemas (shared with hcs-app).
 *
 * Each schema extends the shared field definitions with sync-specific metadata
 * (syncedAt, createdByRunId), uses strict: false so undeclared KashFlow fields
 * are still persisted, and adds syncConfig statics for the sync engine.
 *
 * syncConfig is the one place an entity's sync metadata is declared; the sync
 * engine (src/sync/entities.js), the manual pull, the history page, the Mongo
 * indexes (src/db/mongo.js) and dedup (src/db/dedup.js) all derive from it:
 *
 *   summaryKey        key in run counts, the Mongo write summary and Discord
 *                     (the collection name comes from the model itself)
 *   keyField          upsert key and unique index; fallbackKeyFields are tried
 *                     in order when a row lacks it, and get non-unique indexes
 *   scopeFields       fields the key is unique within (the unique index is the
 *                     composite scopeFields + keyField)
 *   dedup             included in the dashboard/CLI duplicate cleanup
 *   listOnly          the list payload is all there is — no detail phase
 *   lookupField       what KashFlow's detail endpoint is addressed by; its
 *                     presence makes the entity pullable on demand (and it gets
 *                     a non-unique index)
 *   protectedFields   never overwritten by a sync
 *   appOwned          { marker, fields }: fields the platform takes over once
 *                     it sets them. While a stored document has `marker`, a
 *                     sync keeps those fields; until then KashFlow fills them
 *   volatileFields    kept out of the content hash (see buildUpsertUpdate)
 *   transform         normalises a payload before upsert
 */

const { uuidField } = schemas;

// Fields that only hcs-sync writes; kept separate from the shared schema.
const syncOnlyFields = {
  syncedAt: { type: Date, default: null },
  detailSyncedAt: { type: Date, default: null },
  createdByRunId: { type: String, default: null },
};

/**
 * Fields managed internally by the sync engine — excluded from payload
 * flattening (buildUpsertUpdate) and audit diffs (deepDiff).
 */
export const SYNC_INTERNAL_FIELDS = new Set([
  '_id', '__v', 'data', 'uuid',
  'syncedAt', 'detailSyncedAt', 'createdAt', 'updatedAt', 'createdByRunId',
  // missingSince — the bank/quote/invoice/project/customer/purchase/supplier soft-delete grace timer (see run.js). Sync-owned and
  // never returned by KashFlow, so it must not reach the payload or the audit
  // diff, which walks the union of stored and incoming keys and would otherwise
  // report it 'removed' on every run.
  'missingSince',
]);

/** Build a Mongoose schema from shared entity definition + sync extras. */
function buildSchema(entity, extraFields = {}, schemaOpts = {}) {
  const schema = new mongoose.Schema(
    { uuid: uuidField, ...syncOnlyFields, ...entity.fields, ...extraFields },
    { collection: entity.collection, strict: false, minimize: false, timestamps: true, ...schemaOpts },
  );
  entity.indexes.forEach(idx => schema.index(idx.fields, idx.options));
  return schema;
}

// ── Customer ────────────────────────────────────────────────────────────

// missingSince: the soft-delete grace timer for customers KashFlow no longer
// lists, as for quotes below.
const CustomerSchema = buildSchema(schemas.customer, {
  missingSince: { type: Date, default: null },
});

CustomerSchema.statics.syncConfig = {
  summaryKey: 'customers',
  keyField: 'Id',
  dedup: true,
  lookupField: 'Code',
  protectedFields: [],
};

export const Customer =
  mongoose.models.customer || mongoose.model('customer', CustomerSchema);

// ── Supplier ────────────────────────────────────────────────────────────

// missingSince: the soft-delete grace timer for suppliers KashFlow no longer
// lists, as for customers above.
const SupplierSchema = buildSchema(schemas.supplier, {
  missingSince: { type: Date, default: null },
});

SupplierSchema.statics.syncConfig = {
  summaryKey: 'suppliers',
  keyField: 'Id',
  dedup: true,
  lookupField: 'Code',
  // CISDetailsSet* are hcs-app's marker that someone set the CIS deduction
  // rate and references by hand (Edit CIS Details). KashFlow never sends them;
  // protecting them is belt and braces.
  protectedFields: ['Subcontractor', 'IsSubcontractor', 'CISRate', 'CISNumber', 'CISDetailsSetAt', 'CISDetailsSetBy'],
  // hcs-app owns the CIS rate and references once a user sets them there;
  // KashFlow's values fill them until then.
  appOwned: { marker: 'CISDetailsSetAt', fields: ['WithholdingTaxRate', 'WithholdingTaxReferences'] },
};

export const Supplier =
  mongoose.models.supplier || mongoose.model('supplier', SupplierSchema);

// ── Invoice ─────────────────────────────────────────────────────────────

// strict:false because KashFlow's documented payment-line shape is incomplete
// (BankReconciliationId, for one, is undocumented but always present), and
// upserts go through the native driver, so undeclared fields are already on
// disk — a strict sub-schema would hide them on read rather than remove them.
// Guarded for the same reason as bankReconciliation below: paymentLineFields
// arrived in hcs-schemas 2.1.0, and that dependency is a branch tip. Against an
// older one the lines stay Mixed, which is what they were before.
const InvoicePaymentLineSchema = schemas.invoice.paymentLineFields
  ? new mongoose.Schema(schemas.invoice.paymentLineFields, { _id: false, strict: false })
  : null;

// Overrides the [{}] Mixed that schemas.invoice.fields still carries for the
// benefit of consumers that only spread `...fields` (see hcs-schemas 2.1.0).
// missingSince: the soft-delete grace timer for invoices KashFlow stops
// listing for their customer, as for quotes below.
const InvoiceSchema = buildSchema(schemas.invoice, {
  ...(InvoicePaymentLineSchema ? { PaymentLines: [InvoicePaymentLineSchema] } : {}),
  missingSince: { type: Date, default: null },
});

/**
 * Mutate an invoice item in-place, converting KashFlow's date strings to real
 * Dates. Mirrors preparePurchaseForUpsert, minus the CIS stamping (that is a
 * purchase-side concept).
 *
 * Without this, upserts go through the native driver with $literal-wrapped
 * values, which bypasses Mongoose casting entirely — so a `Date` declaration in
 * the schema is not enough on its own and payment dates stay as
 * "YYYY-MM-DD HH:mm:ss" strings that no date-range query can touch.
 */
export function prepareInvoiceForUpsert(item) {
  item.IssuedDate      = toDate(item.IssuedDate);
  item.DueDate         = toDate(item.DueDate);
  item.PaidDate        = toDate(item.PaidDate);
  item.CreatedDate     = toDate(item.CreatedDate);
  item.LastPaymentDate = toDate(item.LastPaymentDate);

  if (Array.isArray(item.PaymentLines)) {
    for (const pl of item.PaymentLines) {
      pl.Date = toDate(pl.Date);
    }
  }

  return item;
}

InvoiceSchema.statics.syncConfig = {
  summaryKey: 'invoices',
  keyField: 'Id',
  dedup: true,
  lookupField: 'Number',
  protectedFields: [],
  transform: prepareInvoiceForUpsert,
};

export const Invoice =
  mongoose.models.invoice || mongoose.model('invoice', InvoiceSchema);

// ── Quote ───────────────────────────────────────────────────────────────

// missingSince: the soft-delete grace timer for quotes KashFlow stops listing
// (it deletes a quote when converting it to an invoice). Sync-owned, as for
// BankTransaction below.
const QuoteSchema = buildSchema(schemas.quote, {
  missingSince: { type: Date, default: null },
});

// KashFlow's quote list and detail responses carry no Id, so a quote keys on
// Number when Id is absent. The stored quote docs have no Id either: quotes
// were keyed on Number until fd032fa (Feb 2026) switched them to Id, after
// which every quote row was skipped. Keying on Number matches those docs, so
// no duplicates are created. (Dedup groups on Id, so it skips quotes.)
QuoteSchema.statics.syncConfig = {
  summaryKey: 'quotes',
  keyField: 'Id',
  fallbackKeyFields: ['Number'],
  dedup: true,
  lookupField: 'Number',
  protectedFields: [],
};

export const Quote =
  mongoose.models.quote || mongoose.model('quote', QuoteSchema);

// ── Purchase ────────────────────────────────────────────────────────────

// strict:false for the same reason as invoices — see InvoicePaymentLineSchema.
const PurchasePaymentLineSchema = new mongoose.Schema(
  schemas.purchase.paymentLineFields,
  { _id: false, strict: false }
);

// missingSince: the soft-delete grace timer for purchases KashFlow stops
// listing for their supplier, as for invoices above.
const PurchaseSchema = buildSchema(schemas.purchase, {
  PaymentLines: [PurchasePaymentLineSchema],
  missingSince: { type: Date, default: null },
});

// ── Purchase transform helpers ──────────────────────────────────────────

/**
 * Convert a KashFlow date string (e.g. "2025-12-10 12:00:00") to a JS Date.
 * Returns null for null / undefined / empty / unparseable values.
 */
export function toDate(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) return isNaN(value.getTime()) ? null : value;
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : d;
}

/**
 * Compute the CIS TaxYear and TaxMonth for a given date.
 *
 * Rules:
 *   Tax year starts 6 April.  A date before 6 April belongs to the previous year.
 *   Tax month 1 = 6 Apr \u2013 5 May, month 2 = 6 May \u2013 5 Jun, \u2026, month 12 = 6 Mar \u2013 5 Apr.
 *
 * Returns { TaxYear: Number, TaxMonth: Number } or null if the date is invalid.
 */
export function computeCisTaxPeriod(date) {
  const d = toDate(date);
  if (!d) return null;

  // KashFlow dates represent UK local time.  Extract date parts in
  // Europe/London so that e.g. "2026-04-05T23:00:00Z" (6 Apr 2026 BST)
  // is correctly treated as 6 April, not 5 April.
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(d);

  const year  = Number(parts.find(p => p.type === 'year').value);
  const month = Number(parts.find(p => p.type === 'month').value) - 1; // 0-based
  const day   = Number(parts.find(p => p.type === 'day').value);

  // Tax year that this date falls in (labelled by the starting calendar year).
  const taxYear = (month > 3 || (month === 3 && day >= 6)) ? year : year - 1;

  // Months elapsed since 6 April of the tax year.
  let monthDiff = (month - 3) + (year - taxYear) * 12;
  if (day < 6) monthDiff -= 1;
  const taxMonth = monthDiff + 1; // 1-based

  return { TaxYear: taxYear, TaxMonth: taxMonth };
}

/**
 * Mutate a purchase item in-place:
 *   1. Convert date-string fields to proper JS Date objects.
 *   2. Compute and set TaxYear / TaxMonth from the earliest payment date.
 */
export function preparePurchaseForUpsert(item) {
  // --- Convert top-level date fields --------------------------------
  item.PaidDate   = toDate(item.PaidDate);
  item.IssuedDate = toDate(item.IssuedDate);
  item.DueDate    = toDate(item.DueDate);

  // --- Convert PaymentLines date fields -----------------------------
  if (Array.isArray(item.PaymentLines)) {
    for (const pl of item.PaymentLines) {
      pl.PayDate = toDate(pl.PayDate);
      pl.Date    = toDate(pl.Date);
    }
  }

  // --- Derive reference date: earliest actual payment ----------------
  let refDate = null;
  if (Array.isArray(item.PaymentLines)) {
    for (const pl of item.PaymentLines) {
      const d = pl.PayDate || pl.Date;
      if (d && (!refDate || d < refDate)) refDate = d;
    }
  }
  if (!refDate && item.PaidDate) refDate = item.PaidDate;

  // --- Compute CIS tax period (payments only) ------------------------
  // CIS returns report payments in the month they were made, so an unpaid
  // purchase carries no stamp. Explicit nulls clear any stale stamp a
  // previous sync derived from IssuedDate.
  const period = computeCisTaxPeriod(refDate);
  item.TaxYear  = period ? period.TaxYear  : null;
  item.TaxMonth = period ? period.TaxMonth : null;

  return item;
}

PurchaseSchema.statics.syncConfig = {
  summaryKey: 'purchases',
  keyField: 'Id',
  dedup: true,
  lookupField: 'Number',
  protectedFields: ['SubmissionDate'],
  transform: preparePurchaseForUpsert,
};

export const Purchase =
  mongoose.models.purchase || mongoose.model('purchase', PurchaseSchema);

// ── Project ─────────────────────────────────────────────────────────────

// missingSince: the soft-delete grace timer for projects KashFlow stops
// listing for their customer, as for quotes above.
const ProjectSchema = buildSchema(schemas.project, {
  deletedAt: { type: Date, default: null },
  lastSeenRun: Date,
  missingSince: { type: Date, default: null },
});

ProjectSchema.statics.syncConfig = {
  summaryKey: 'projects',
  keyField: 'Id',
  dedup: true,
  lookupField: 'Number',
  fallbackKeyField: 'Number',
  protectedFields: [],
};

export const Project =
  mongoose.models.project || mongoose.model('project', ProjectSchema);

// ── Nominal ─────────────────────────────────────────────────────────────

const NominalSchema = buildSchema(schemas.nominal);

NominalSchema.statics.syncConfig = {
  summaryKey: 'nominals',
  keyField: 'Id',
  dedup: true,
  fallbackKeyFields: ['Code'],
  fallbackKeyField: 'Code',
  protectedFields: [],
};

export const Nominal =
  mongoose.models.nominal || mongoose.model('nominal', NominalSchema);

// ── Note ────────────────────────────────────────────────────────────────

const NoteSchema = buildSchema(schemas.note);

export const Note =
  mongoose.models.note || mongoose.model('note', NoteSchema);

// ── VATRate ──────────────────────────────────────────────────────────────

const VATRateSchema = buildSchema(schemas.vatRate);

VATRateSchema.statics.syncConfig = {
  summaryKey: 'vatRates',
  keyField: 'VATId',
  protectedFields: [],
};

export const VATRate =
  mongoose.models.vatrate || mongoose.model('vatrate', VATRateSchema);

// ── BankAccount ─────────────────────────────────────────────────────────

const BankAccountSchema = buildSchema(schemas.bankAccount);

BankAccountSchema.statics.syncConfig = {
  summaryKey: 'bankAccounts',
  keyField: 'Id',
  fallbackKeyFields: ['Code'],
  fallbackKeyField: 'Code',
  protectedFields: [],
};

export const BankAccount =
  mongoose.models.bankaccount || mongoose.model('bankaccount', BankAccountSchema);

// ── BankTransaction ─────────────────────────────────────────────────────

// missingSince is declared here rather than in the shared schema because it is
// hcs-sync's own bookkeeping: hcs-app never reads it. See the soft-delete sweep
// in run.js — a row must be absent from KashFlow across a grace window, not one
// fetch, before it is soft-deleted.
const BankTransactionSchema = buildSchema(schemas.bankTransaction, {
  missingSince: { type: Date, default: null },
});

/**
 * Mutate a bank transaction in-place, converting KashFlow's date string to a
 * real Date.
 *
 * The schema has always declared `Date: Date`, but every row on disk held a
 * "2022-03-31 12:00:00" string, because upserts go through the native driver
 * with $literal-wrapped values and so never hit Mongoose casting. Reconciliation
 * needs date-range queries over this collection, which a string cannot serve
 * (lexical ordering happens to agree for this format, but $gte against a Date
 * matches nothing at all).
 */
export function prepareBankTransactionForUpsert(item) {
  item.Date = toDate(item.Date);
  return item;
}

BankTransactionSchema.statics.syncConfig = {
  summaryKey: 'bankTransactions',
  keyField: 'Id',
  // An internal transfer is two ledger lines sharing one KashFlow Id, one per
  // account, so the key is (AccountId, Id), not Id alone.
  scopeFields: ['AccountId'],
  protectedFields: [],
  transform: prepareBankTransactionForUpsert,
  // Balance is KashFlow's running balance, computed per request. Rows sharing a
  // Date come back in an arbitrary order, so their balances are permuted between
  // fetches and the value churns without any accounting fact changing. Treated
  // as volatile: kept out of _kfHash and only rewritten when real content moves.
  // hcs-schemas declares it list-only/server-computed and nothing reads it.
  volatileFields: ['Balance'],
};

export const BankTransaction =
  mongoose.models.banktransaction || mongoose.model('banktransaction', BankTransactionSchema);

// ── BankReconciliation ──────────────────────────────────────────────────

/**
 * Guarded: @cappytech/hcs-schemas is a branch-tip dependency, so an image can
 * be built against a version predating the bankReconciliation entity (2.1.0).
 * Unguarded, that throws at import time and takes down the WHOLE sync —
 * customers, invoices, purchases and all — over one optional collection.
 *
 * Absent means reconciliations are simply not synced; run.js checks the model
 * before its fan-out.
 */
const BankReconciliationSchema = schemas.bankReconciliation
  ? buildSchema(schemas.bankReconciliation)
  : null;

/**
 * Mutate a reconciliation in-place: coerce dates, normalise the nested
 * transaction dates, and materialise the ReconKey composite.
 *
 * AccountId must already have been injected by the caller during the
 * per-account fan-out — KashFlow carries it only in the request URL. A
 * reconciliation without one cannot be attributed to an account, and its Id is
 * only known to be unique *within* an account, so it is dropped rather than
 * risk overwriting another account's identically-numbered reconciliation.
 */
export function prepareBankReconciliationForUpsert(item) {
  item.StartDate = toDate(item.StartDate);
  item.EndDate   = toDate(item.EndDate);

  if (Array.isArray(item.Transactions)) {
    for (const t of item.Transactions) {
      t.Date = toDate(t.Date);
    }
  }

  // Leaving ReconKey unset makes the row fail the engine's missing-key check,
  // which counts and skips it rather than writing an unattributable document.
  item.ReconKey =
    item.AccountId != null && item.Id != null
      ? `${item.AccountId}:${item.Id}`
      : null;

  return item;
}

if (BankReconciliationSchema) {
  BankReconciliationSchema.statics.syncConfig = {
    summaryKey: 'bankReconciliations',
    keyField: 'ReconKey',
    protectedFields: [],
    transform: prepareBankReconciliationForUpsert,
  };
}

export const BankReconciliation = BankReconciliationSchema
  ? (mongoose.models.bankreconciliation
     || mongoose.model('bankreconciliation', BankReconciliationSchema))
  : null;

// ── Journal ─────────────────────────────────────────────────────────────

const JournalSchema = buildSchema(schemas.journal);

JournalSchema.statics.syncConfig = {
  summaryKey: 'journals',
  keyField: 'Id',
  fallbackKeyFields: ['Number'],
  listOnly: true,
  lookupField: 'Number',
  fallbackKeyField: 'Number',
  protectedFields: [],
};

export const Journal =
  mongoose.models.journal || mongoose.model('journal', JournalSchema);

// ── Product ─────────────────────────────────────────────────────────────

const ProductSchema = buildSchema(schemas.product);

ProductSchema.statics.syncConfig = {
  summaryKey: 'products',
  keyField: 'Id',
  fallbackKeyFields: ['Code'],
  listOnly: true,
  lookupField: 'Code',
  fallbackKeyField: 'Code',
  protectedFields: [],
};

export const Product =
  mongoose.models.product || mongoose.model('product', ProductSchema);

// ── PurchaseOrder ───────────────────────────────────────────────────────

const PurchaseOrderSchema = buildSchema(schemas.purchaseOrder);

PurchaseOrderSchema.statics.syncConfig = {
  summaryKey: 'purchaseOrders',
  keyField: 'Id',
  fallbackKeyFields: ['Number'],
  listOnly: true,
  lookupField: 'Number',
  fallbackKeyField: 'Number',
  protectedFields: [],
};

export const PurchaseOrder =
  mongoose.models.purchaseorder || mongoose.model('purchaseorder', PurchaseOrderSchema);

// ── PaymentMethod ───────────────────────────────────────────────────────
// The names behind invoice/purchase PaymentLines[].Method, which KashFlow
// stores as a bare Id. Two lists (GET /paymentmethods/invoice and /purchase),
// so rows carry Type and the key is (Type, Id). Not listOnly: run.js upserts
// each type with its own scope.

const PaymentMethodSchema = buildSchema(schemas.paymentMethod);

PaymentMethodSchema.statics.syncConfig = {
  summaryKey: 'paymentMethods',
  keyField: 'Id',
  scopeFields: ['Type'],
  protectedFields: [],
};

export const PaymentMethod =
  mongoose.models.paymentmethod || mongoose.model('paymentmethod', PaymentMethodSchema);

// ── QuoteCategory / PurchaseOrderCategory ───────────────────────────────

const QuoteCategorySchema = buildSchema(schemas.quoteCategory);

QuoteCategorySchema.statics.syncConfig = {
  summaryKey: 'quoteCategories',
  keyField: 'Number',
  listOnly: true,
  protectedFields: [],
};

export const QuoteCategory =
  mongoose.models.quotecategory || mongoose.model('quotecategory', QuoteCategorySchema);

const PurchaseOrderCategorySchema = buildSchema(schemas.purchaseOrderCategory);

PurchaseOrderCategorySchema.statics.syncConfig = {
  summaryKey: 'purchaseOrderCategories',
  keyField: 'Number',
  listOnly: true,
  protectedFields: [],
};

export const PurchaseOrderCategory =
  mongoose.models.purchaseordercategory || mongoose.model('purchaseordercategory', PurchaseOrderCategorySchema);

// ── Currency ────────────────────────────────────────────────────────────

const CurrencySchema = buildSchema(schemas.currency);

CurrencySchema.statics.syncConfig = {
  summaryKey: 'currencies',
  keyField: 'Id',
  fallbackKeyFields: ['Code'],
  listOnly: true,
  fallbackKeyField: 'Code',
  protectedFields: [],
};

export const Currency =
  mongoose.models.currency || mongoose.model('currency', CurrencySchema);

// ── Country ─────────────────────────────────────────────────────────────

const CountrySchema = buildSchema(schemas.country);

CountrySchema.statics.syncConfig = {
  summaryKey: 'countries',
  keyField: 'Id',
  fallbackKeyFields: ['Code'],
  listOnly: true,
  fallbackKeyField: 'Code',
  protectedFields: [],
};

export const Country =
  mongoose.models.country || mongoose.model('country', CountrySchema);

// ── AccountingPeriod ────────────────────────────────────────────────────

const AccountingPeriodSchema = buildSchema(schemas.accountingPeriod);

AccountingPeriodSchema.statics.syncConfig = {
  summaryKey: 'accountingPeriods',
  keyField: 'Id',
  listOnly: true,
  protectedFields: [],
};

export const AccountingPeriod =
  mongoose.models.accountingperiod || mongoose.model('accountingperiod', AccountingPeriodSchema);

// ── VatReturn ───────────────────────────────────────────────────────────

const VatReturnSchema = buildSchema(schemas.vatReturn);

VatReturnSchema.statics.syncConfig = {
  summaryKey: 'vatReturns',
  keyField: 'Id',
  listOnly: true,
  lookupField: 'Id',
  protectedFields: [],
};

export const VatReturn =
  mongoose.models.vatreturn || mongoose.model('vatreturn', VatReturnSchema);

// ── Convenience map ─────────────────────────────────────────────────────

const models = {
  Customer,
  Supplier,
  Invoice,
  Quote,
  Purchase,
  Project,
  Nominal,
  Note,
  VATRate,
  BankAccount,
  BankTransaction,
  BankReconciliation,
  Journal,
  Product,
  PurchaseOrder,
  QuoteCategory,
  PaymentMethod,
  PurchaseOrderCategory,
  Currency,
  Country,
  AccountingPeriod,
  VatReturn,
};

export default models;
