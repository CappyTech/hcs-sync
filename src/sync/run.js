import mongoose from 'mongoose';
import logger from '../util/logger.js';
import createClient from '../kashflow/client.js';
import config from '../config.js';
import progress from '../server/progress.js';
import { connectMongoose, isMongooseEnabled } from '../db/mongoose.js';
import { ensureKashflowIndexes } from '../db/mongo.js';
import { Customer, Supplier, Invoice, Quote, Purchase, Project, Nominal, VATRate, BankAccount, BankTransaction, BankReconciliation, PaymentMethod } from '../server/models/kashflow.js';
import { buildUpsertUpdate, applyDetailSyncedAt, createBulkUpserter, sweepMissing, sweepMissingBankTransactions } from './upsert.js';
import { describeEntity, LIST_ONLY_MODELS } from './entities.js';
import { upsertBankLines, waitForBankPull } from './bankLines.js';
import { checkFreshness } from './freshness.js';

function createPool(limit, label, handler, onProgress) {
  return async (items) => {
    const results = new Array(items.length);
    let nextIndex = 0;
    let done = 0;
    const total = items.length;
    const workers = new Array(Math.min(limit, total)).fill(0).map(async () => {
      while (true) {
        const idx = nextIndex++;
        if (idx >= total) return;
        try {
          results[idx] = await handler(items[idx], idx);
        } finally {
          done += 1;
          if (onProgress) onProgress({ label, done, total });
        }
      }
    });
    await Promise.all(workers);
    return results;
  };
}

function pickCode(x) {
  return x?.Code ?? x?.code ?? x?.CustomerCode ?? x?.SupplierCode ?? null;
}

function pickNumber(x) {
  return x?.Number ?? x?.number ?? null;
}

function pickId(x) {
  return x?.Id ?? x?.id ?? null;
}

function isMissingKey(value) {
  if (value === null || typeof value === 'undefined') return true;
  if (typeof value === 'string' && value.trim() === '') return true;
  return false;
}

function createSkipCounter() {
  let skippedMissingKey = 0;
  return {
    incMissingKey: () => {
      skippedMissingKey += 1;
    },
    getMissingKey: () => skippedMissingKey,
  };
}

function addMongoStats(target, stats) {
  if (!stats) return target;
  if (!target) target = { attemptedOps: 0, affected: 0, upserted: 0, matched: 0, modified: 0 };
  const n = (v) => Number(v) || 0;
  target.attemptedOps = n(target.attemptedOps) + n(stats.attemptedOps);
  target.affected = n(target.affected) + n(stats.affected);
  target.upserted = n(target.upserted) + n(stats.upserted);
  target.matched = n(target.matched) + n(stats.matched);
  target.modified = n(target.modified) + n(stats.modified);
  return target;
}

/**
 * Replace this run's count for every collection whose KashFlow fetch failed with
 * the previous run's count, so a transient fetch error is neither reported nor
 * persisted as a drop to zero.
 *
 * A failed fetch means we did not observe the collection this run — not that it
 * emptied. Carrying the prior count forward makes before === after downstream, so
 * summariseRunChanges emits no delta, and it also stops the mirror-image phantom
 * on recovery (a real 0 stored this run would read as "0 → 40" next run). A
 * collection with no prior count (nothing to carry) is left untouched.
 *
 * Pure and side-effect-free: returns a new object, mutates neither argument.
 *
 * @param {object|null} prev   previous run's counts
 * @param {object|null} curr   this run's counts
 * @param {Iterable<string>} failed  count-keys whose fetch failed this run
 * @returns {object} counts with failed-fetch collections carried forward
 */
function carryForwardFailedCounts(prev, curr, failed) {
  const out = { ...(curr || {}) };
  if (!prev) return out;
  for (const name of failed || []) {
    if (prev[name] != null) out[name] = prev[name];
  }
  return out;
}

// ── Run context ──────────────────────────────────────────────────────────────
// Per-run state shared by the phase helpers below: stage and log plumbing, the
// Mongo write tallies that become the run summary, and the audit wiring.

function createRunContext({ runId, recordLog }) {
  const ctx = {
    runId,
    stage: 'initialising',
    mongoSummary: {},
    mongoDetails: {},
    auditCol: null,
  };
  ctx.emitLog = (level, message, meta) => {
    if (!recordLog) return;
    Promise.resolve(recordLog({ level, message, stage: ctx.stage, meta })).catch(() => {});
  };
  ctx.setStage = (nextStage) => {
    ctx.stage = nextStage;
    progress.setStage(nextStage);
    ctx.emitLog('info', 'Stage changed', { stage: nextStage });
  };
  ctx.auditOpts = (collectionName) => (
    ctx.auditCol ? { auditCollection: ctx.auditCol, runId, collectionName } : null
  );
  return ctx;
}

/**
 * Fold one upserter's results into the run summary and log them.
 *
 * Accumulates rather than assigns: the bank-transaction and reconciliation
 * fan-outs write the same summaryKey once per account, and a plain assignment
 * left mongoDetails holding only the last account's filters.
 */
function recordUpserterResult(ctx, summaryKey, upserter, label = summaryKey) {
  const stats = upserter.getStats();
  ctx.mongoSummary[summaryKey] = addMongoStats(ctx.mongoSummary[summaryKey], stats);
  const added = upserter.getUpsertedFilters();
  const existing = ctx.mongoDetails[summaryKey];
  if (added?.filters?.length) {
    const cap = added.maxCapturedUpserts || 2000;
    ctx.mongoDetails[summaryKey] = {
      filters: (existing?.filters || []).concat(added.filters).slice(0, cap),
      truncated: Boolean(existing?.truncated) || Boolean(added.truncated),
      maxCapturedUpserts: cap,
    };
  } else if (!existing) {
    ctx.mongoDetails[summaryKey] = added;
  }
  logger.info({ mongo: { [summaryKey]: stats } }, `Mongo upsert summary (${label})`);
  ctx.emitLog('info', `Mongo upsert summary (${label})`, { stats });
}

function logProgressEvery(label, steps, message) {
  return ({ done, total }) => {
    const step = Math.max(1, Math.ceil(total / steps));
    if (done % step === 0 || done === total) logger.info({ label, done, total }, message);
  };
}

// ── Key pickers ──────────────────────────────────────────────────────────────

/** Key on the first of `keyFields` the row actually carries. */
function firstPresentKey(keyFields) {
  return (row) => {
    for (const keyField of keyFields) {
      if (!isMissingKey(row[keyField])) return { keyField, keyValue: row[keyField] };
    }
    return null;
  };
}

/** Nominals and bank accounts: Id when present, otherwise Code (either casing). */
function pickIdOrCode(row) {
  const id = pickId(row);
  const keyValue = id != null ? id : pickCode(row);
  if (isMissingKey(keyValue)) return null;
  return { keyField: id != null ? 'Id' : 'Code', keyValue };
}

// ── List phase ───────────────────────────────────────────────────────────────

// GET /customers/{code}/projects allows at most 100 per page.
const CUSTOMER_PROJECTS_PERPAGE = 100;

/**
 * List every project.
 *
 * GET /projects is a bare array capped at 200 rows: it ignores `page` (page 2
 * repeats page 1) and returns 200 rows however large `perpage` is (0.17.2 and
 * 0.17.3 both still listed exactly 200, newest first, against about 1,500 jobs
 * in KashFlow). GET /customers/{code}/projects is properly paginated, so every
 * customer's projects are listed there and merged with the GET /projects page,
 * which still catches a recent project with no customer. Rows are de-duplicated
 * on Number, the per-customer row winning.
 *
 * A customer the per-customer endpoint 404s is taken as having no projects.
 * Any other per-customer failure drops back to the GET /projects page alone
 * (the pre-0.17.4 list) with a warning, rather than failing the run.
 *
 * `seenByCustomer` feeds the missing-project sweep (see sweepMissingPerParent):
 * each customer code maps to the project Numbers its listing returned, or null
 * when the listing 404'd or held a row without a Number, which both mean "do
 * not sweep this customer". When the per-customer listing fell back, the map is
 * empty and nothing is swept. `fromCustomers` is how many rows those listings
 * returned in all.
 *
 * @returns {Promise<{projects: object[], seenByCustomer: Map<string, Array|null>, fromCustomers: number}>}
 */
async function listProjects(kf, customers) {
  const codes = [...new Set((customers || []).map(pickCode).filter((c) => !isMissingKey(c)))];
  const seenByCustomer = new Map();
  const listForCustomer = async (code) => {
    let rows;
    try {
      rows = await kf.projects.listAllForCustomer(code, { perpage: CUSTOMER_PROJECTS_PERPAGE });
    } catch (err) {
      if (err?.response?.status !== 404) throw err;
      seenByCustomer.set(code, null);
      return [];
    }
    const numbers = (rows || []).map(pickNumber);
    seenByCustomer.set(code, numbers.some((n) => isMissingKey(n)) ? null : numbers);
    return rows || [];
  };
  const [recent, perCustomer] = await Promise.all([
    kf.projects.listAll({ perpage: 200 }),
    createPool(config.concurrency || 4, 'projects:per-customer', listForCustomer)(codes)
      .catch((err) => {
        logger.warn({ err: err.message }, 'Per-customer projects listing failed; using GET /projects (200 rows) alone and skipping the missing-project sweep');
        seenByCustomer.clear();
        return [];
      }),
  ]);

  const byNumber = new Map();
  const unnumbered = [];
  for (const row of [...perCustomer.flat(), ...(recent || [])]) {
    if (!row || typeof row !== 'object') continue;
    const number = pickNumber(row);
    if (number == null) { unnumbered.push(row); continue; }
    if (!byNumber.has(number)) byNumber.set(number, row);
  }
  const projects = [...byNumber.values(), ...unnumbered];
  const fromCustomers = perCustomer.reduce((n, rows) => n + (rows?.length || 0), 0);
  logger.info({
    projectsListed: projects.length, fromCustomers, fromProjectsList: recent?.length || 0, customers: codes.length,
  }, 'Fetched projects list');
  return { projects, seenByCustomer, fromCustomers };
}

/**
 * Fetch every list endpoint in parallel.
 *
 * Customers, suppliers, projects and nominals are required: the run cannot do
 * anything useful without them, so their failure fails the run. Everything else
 * is best-effort — a failure is logged, recorded in `failedFetches` and turned
 * into an empty list so the rest of the run continues.
 */
async function fetchLists(kf, failedFetches) {
  const listOrEmpty = (key, label, promise) =>
    promise.catch((e) => { logger.warn({ err: e.message }, `Failed to fetch ${label}`); failedFetches.add(key); return []; });
  // Projects are listed per customer, so they wait on the customers list.
  const customersListed = kf.customers.listAll({ perpage: 200 });
  let projectListing = { seenByCustomer: new Map(), fromCustomers: 0 };

  const [
    customers, suppliers, projects, nominals, vatRates, bankAccounts,
    journals, products, purchaseOrders, quoteCategories,
    purchaseOrderCategories, currencies, countries,
    accountingPeriods, vatReturns, paymentMethods,
  ] = await Promise.all([
    customersListed,
    kf.suppliers.listAll({ perpage: 200 }),
    customersListed.then((rows) => listProjects(kf, rows)).then((listing) => {
      projectListing = listing;
      return listing.projects;
    }),
    kf.nominals.list(),
    listOrEmpty('vatRates', 'VAT rates', kf.vatRates.list()),
    listOrEmpty('bankAccounts', 'bank accounts', kf.bankAccounts.list()),
    listOrEmpty('journals', 'journals', kf.journals.listAll({ perpage: 200 })),
    listOrEmpty('products', 'products', kf.products.listAll({ perpage: 200 })),
    listOrEmpty('purchaseOrders', 'purchase orders', kf.purchaseOrders.listAll({ perpage: 200 })),
    listOrEmpty('quoteCategories', 'quote categories', kf.quoteCategories.list()),
    listOrEmpty('purchaseOrderCategories', 'purchase order categories', kf.purchaseOrderCategories.list()),
    listOrEmpty('currencies', 'currencies', kf.currencies.list()),
    listOrEmpty('countries', 'countries', kf.countries.list()),
    listOrEmpty('accountingPeriods', 'accounting periods', kf.accountingPeriods.list()),
    listOrEmpty('vatReturns', 'VAT returns', kf.vatReturns.list()),
    listPaymentMethods(kf, listOrEmpty),
  ]);

  const lists = {
    customers, suppliers, projects, nominals, vatRates, bankAccounts,
    journals, products, purchaseOrders, quoteCategories,
    purchaseOrderCategories, currencies, countries,
    accountingPeriods, vatReturns, paymentMethods,
  };
  return { lists, projectListing };
}

export const PAYMENT_METHOD_TYPES = ['invoice', 'purchase'];

/**
 * Both payment-method lists, each row tagged with the Type it came from.
 * KashFlow keeps separate lists for sales and purchase payments.
 */
async function listPaymentMethods(kf, listOrEmpty) {
  const perType = await Promise.all(PAYMENT_METHOD_TYPES.map((type) =>
    listOrEmpty('paymentMethods', `${type} payment methods`, Promise.resolve().then(() => kf.paymentMethods.list(type)))
      .then((rows) => (rows || [])
        .filter((row) => typeof row === 'object' && row != null)
        .map((row) => ({ ...row, Type: type })))));
  return perType.flat();
}

/**
 * Generic list upsert for entities with no detail phase. The key is picked per
 * row — by default the first present of the model's keyField and
 * fallbackKeyFields (e.g. Id, then Code). The run-summary key and audit
 * collection come from the model's syncConfig.
 *
 * `scope`, when given, is merged into every filter, making the effective key
 * the composite (scope..., keyField). Bank transactions need this: KashFlow
 * returns an internal transfer in both accounts' feeds, so the key has to be
 * per-account or the two halves overwrite each other.
 */
async function upsertSimpleList(ctx, { model, rows, pickKey, scope, label }) {
  if (!rows?.length) return;
  const { summaryKey, collectionName, keyFields } = describeEntity(model);
  pickKey ??= firstPresentKey(keyFields);
  const up = createBulkUpserter(model, { captureUpserts: true, audit: ctx.auditOpts(collectionName) });
  const skip = createSkipCounter();
  for (const row of rows) {
    if (typeof row !== 'object' || row == null) continue;
    const key = pickKey(row);
    if (!key) { skip.incMissingKey(); continue; }
    const { keyField, keyValue } = key;
    await up.push({ updateOne: { filter: { ...(scope || {}), [keyField]: keyValue }, update: buildUpsertUpdate({ keyField, keyValue, payload: row, runId: ctx.runId, model }), upsert: true } });
  }
  await up.flush();
  recordUpserterResult(ctx, summaryKey, up, label);
  if (skip.getMissingKey() > 0) {
    logger.warn({ skippedMissingKey: skip.getMissingKey() }, `Skipped ${summaryKey} upserts with missing key`);
    ctx.emitLog('warn', `Skipped ${summaryKey} upserts with missing key`, { count: skip.getMissingKey() });
  }
}

/** KashFlow returns VATRate as a string; store it as a number and stamp the country. */
function normaliseVatRate(row) {
  const parsed = typeof row.VATRate === 'number' ? row.VATRate : parseFloat(row.VATRate);
  const rate = Number.isFinite(parsed) ? parsed : null;
  return { ...row, VATRate: rate, Rate: rate, CountryCode: 'GB' };
}

/**
 * Upsert the list payloads for collections that have no detail phase.
 *
 * Customers, suppliers and projects are intentionally excluded here — they are
 * always written via the detail phase, with a more complete payload. Writing
 * them twice per run would cause _kfHash to oscillate between the list-field
 * hash and the detail-field hash, producing spurious Modified counts every sync.
 */
async function upsertListPhase(ctx, lists) {
  ctx.setStage('upsert:lists');
  const vatRateRows = (lists.vatRates || [])
    .filter((row) => typeof row === 'object' && row != null)
    .map(normaliseVatRate);
  await Promise.all([
    ...LIST_ONLY_MODELS.map((model) => upsertSimpleList(ctx, { model, rows: lists[model.syncConfig.summaryKey] })),
    upsertSimpleList(ctx, { model: Nominal, rows: lists.nominals, pickKey: pickIdOrCode, label: 'nominals list' }),
    upsertSimpleList(ctx, { model: VATRate, rows: vatRateRows }),
    upsertSimpleList(ctx, { model: BankAccount, rows: lists.bankAccounts, pickKey: pickIdOrCode }),
    ...PAYMENT_METHOD_TYPES.map((type) => upsertSimpleList(ctx, {
      model: PaymentMethod,
      rows: (lists.paymentMethods || []).filter((row) => row.Type === type),
      scope: { Type: type },
      label: `${type} payment methods`,
    })),
  ]);
}

// ── Bank phases ──────────────────────────────────────────────────────────────

/**
 * Bank transactions — fetched per account (KashFlow has no global endpoint).
 * Best-effort: a failing account is logged and skipped so it never breaks the run.
 *
 * @returns {Promise<{fetched: number, softDeleted: number, failures: Array<{accountId, message}>}>}
 *   `failures` lists the accounts whose fetch failed outright. Kept rather than
 *   only logged: it is the difference between "the collection shrank" and "we
 *   did not look", and without it the run reports a clean success.
 */
async function syncBankTransactions(ctx, kf, bankAccounts) {
  const BANK_LINES = describeEntity(BankTransaction);
  const result = { fetched: 0, softDeleted: 0, failures: [] };
  // A pull is refused during a run, but a run can start during a pull.
  await waitForBankPull();
  ctx.setStage('banktransactions:fetch');
  const now = new Date();
  for (const account of bankAccounts) {
    const accountId = pickId(account);
    if (accountId == null) continue;
    try {
      const txs = await kf.bankTransactions.listAll(accountId, { perpage: 200 });
      if (!txs?.length) continue;
      result.fetched += txs.length;

      // Stamped with the account whose feed returned it and keyed on that
      // plus Id (see stampBankLines), by the same function a pull uses.
      const up = await upsertBankLines({ rows: txs, accountId, runId: ctx.runId, audit: ctx.auditOpts(BANK_LINES.collectionName) });
      recordUpserterResult(ctx, BANK_LINES.summaryKey, up);

      // Soft-delete anything KashFlow no longer returns for this account.
      // Reached only after a successful, non-empty fetch — see
      // sweepMissingBankTransactions for why that is not enough on its own.
      const seen = txs.map(t => t?.Id).filter(v => v != null);
      const swept = await sweepMissingBankTransactions({
        model: BankTransaction, accountId, seen, now, graceMs: config.bankSweepGraceMs,
      });
      if (swept.pending > 0) {
        logger.info({ accountId, pending: swept.pending }, 'Bank transactions absent from KashFlow; awaiting grace window');
        ctx.emitLog('info', 'Bank transactions absent from KashFlow; awaiting grace window', { accountId, count: swept.pending });
      }
      if (swept.softDeleted > 0) {
        result.softDeleted += swept.softDeleted;
        logger.info({ accountId, softDeleted: swept.softDeleted }, 'Soft-deleted bank transactions no longer in KashFlow');
        ctx.emitLog('info', 'Soft-deleted bank transactions no longer in KashFlow', { accountId, count: swept.softDeleted });
      }
    } catch (e) {
      result.failures.push({ accountId, message: e.message });
      logger.warn({ accountId, err: e.message }, 'Failed to fetch bank transactions for account');
      ctx.emitLog('warn', 'Failed to fetch bank transactions for account', { accountId, message: e.message });
    }
  }
  ctx.emitLog('info', 'Fetched bank transactions', {
    accounts: bankAccounts.length,
    transactions: result.fetched,
    softDeleted: result.softDeleted,
    failedAccounts: result.failures.map((f) => f.accountId),
  });
  return result;
}

/**
 * Bank reconciliations — also per account, and mirrored READ-ONLY: hcs-app
 * reconciles locally and never writes back. They are synced so we can compare
 * our state against KashFlow's and take the StartBalance/EndBalance anchors for
 * period sign-off.
 *
 * The list endpoint is asked for reconciliations without their transaction
 * arrays (excludetransactions=true). The per-reconciliation transaction list
 * duplicates data we already hold in banktransactions, and pulling it for every
 * reconciliation on every hourly run would be a large amount of I/O for data
 * that is already there.
 *
 * @returns {Promise<number>} reconciliations upserted
 */
async function syncBankReconciliations(ctx, kf, bankAccounts) {
  let total = 0;
  ctx.setStage('bankreconciliations:fetch');
  for (const account of bankAccounts) {
    const accountId = pickId(account);
    if (accountId == null) continue;
    try {
      const recons = await kf.bankReconciliations.listAll(accountId, {
        perpage: 200,
        excludetransactions: true,
      });
      if (!recons?.length) continue;

      // KashFlow scopes reconciliation Ids under an account and returns the
      // account nowhere in the body, so both AccountId and the ReconKey
      // composite are injected here. They must be set before the upsert
      // runs, because the engine reads the key field off the row to build
      // its filter — a transform would be too late.
      const rows = [];
      for (const r of recons) {
        if (typeof r !== 'object' || r == null) continue;
        if (r.Id == null) continue;
        r.AccountId = accountId;
        r.ReconKey = `${accountId}:${r.Id}`;
        rows.push(r);
      }
      if (!rows.length) continue;

      total += rows.length;
      await upsertSimpleList(ctx, { model: BankReconciliation, rows });
    } catch (e) {
      // Best-effort, matching the bank-transaction loop: a failing account is
      // logged and skipped so it never breaks the run.
      logger.warn({ accountId, err: e.message }, 'Failed to fetch bank reconciliations for account');
      ctx.emitLog('warn', 'Failed to fetch bank reconciliations for account', { accountId, message: e.message });
    }
  }
  ctx.emitLog('info', 'Fetched bank reconciliations', { accounts: bankAccounts.length, reconciliations: total });
  return total;
}

// ── Detail phases ────────────────────────────────────────────────────────────

const capitalise = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * Fetch each item's full detail from KashFlow and upsert it.
 *
 * @param {object} opts
 * @param {import('mongoose').Model} opts.model  its syncConfig names the run-summary key
 * @param {string} opts.noun         singular, for log lines, e.g. 'invoice'
 * @param {Array}  opts.items        what fetchDetail is called with
 * @param {(item) => Promise<object>} opts.fetchDetail
 * @param {(full, item) => {keyField, keyValue}|null} opts.resolveKey  null skips the row
 * @param {(full, item) => void} [opts.prepare]  mutate the payload before upsert
 * @param {boolean} [opts.stampDetailSyncedAt]
 * @param {boolean} [opts.tolerateErrors]  false lets a failed fetch fail the run
 * @param {(item) => object} [opts.logContext]  identifies the item in log lines
 * @param {string} [opts.progressLogLabel]  when set, logs progress every 5%
 */
async function upsertDetails(ctx, {
  model, noun, items, concurrency,
  fetchDetail, resolveKey, prepare,
  stampDetailSyncedAt = false,
  tolerateErrors = true,
  logContext = (item) => ({ item }),
  progressLogLabel,
}) {
  const { summaryKey, collectionName } = describeEntity(model);
  progress.setItemTotal(summaryKey, items.length);
  progress.setItemDone(summaryKey, 0);
  const upserter = createBulkUpserter(model, { captureUpserts: true, audit: ctx.auditOpts(collectionName) });
  const runNow = new Date();
  let failed = 0;

  const upsertOne = async (item) => {
    const full = await fetchDetail(item);
    if (!full || typeof full !== 'object') {
      failed += 1;
      logger.warn(logContext(item), `${capitalise(noun)} detail returned empty response`);
      return 0;
    }
    const key = resolveKey(full, item);
    if (!key) return 0;
    if (prepare) prepare(full, item);
    // buildUpsertUpdate applies the model's syncConfig.transform itself.
    const update = buildUpsertUpdate({ ...key, payload: full, runId: ctx.runId, model });
    if (stampDetailSyncedAt) applyDetailSyncedAt(update, runNow);
    await upserter.push({ updateOne: { filter: { [key.keyField]: key.keyValue }, update, upsert: true } });
    return 1;
  };

  const onProgress = progressLogLabel
    ? logProgressEvery(progressLogLabel, 20, `${capitalise(noun)} detail progress`)
    : undefined;
  await createPool(concurrency, summaryKey, async (item) => {
    try {
      return await upsertOne(item);
    } catch (err) {
      if (!tolerateErrors) throw err;
      failed += 1;
      logger.warn({ ...logContext(item), err: err.message }, `Failed to process ${noun} detail`);
      return 0;
    } finally {
      progress.incItem(summaryKey, 1);
    }
  }, onProgress)(items);

  await upserter.flush();
  recordUpserterResult(ctx, summaryKey, upserter, `${summaryKey} details`);
  if (failed > 0) {
    logger.warn({ [`${summaryKey}DetailFailed`]: failed }, `Some ${noun} detail fetches failed`);
    ctx.emitLog('warn', `Some ${noun} detail fetches failed`, { [`${summaryKey}DetailFailed`]: failed });
  }
}

/**
 * Detail phase for a parent entity (customer, supplier, project) whose codes
 * come straight from its list. Without Mongo there is nothing to write, so the
 * progress bar is simply marked complete.
 */
async function syncParentDetails(ctx, { mongoEnabled, keys, skippedTotal = keys.length, ...opts }) {
  const { summaryKey } = describeEntity(opts.model);
  if (!mongoEnabled || keys.length === 0) {
    progress.setItemTotal(summaryKey, skippedTotal);
    progress.setItemDone(summaryKey, skippedTotal);
    return;
  }
  ctx.setStage(`${summaryKey}:details`);
  await upsertDetails(ctx, { ...opts, items: keys });
}

/**
 * Phase 1 of a document pipeline: list the documents under each parent
 * (customer or supplier) and collect the { key, number } pairs to fetch.
 *
 * Each row is keyed on the first of `keyFields` it carries (the model's
 * keyField, then its fallbacks). KashFlow's quote list rows carry no Id at all,
 * so quotes fall back to Number; invoices and purchases key on Id.
 *
 * `seenByParent` maps each parent code to the `seenKeyField` values its
 * listing returned. A parent is recorded only once its listFn resolved, so a
 * parent whose listing failed is absent; one whose listing held a row without
 * a seenKeyField value maps to null, because that row's presence cannot be
 * checked. Both mean "do not sweep".
 * (Today a failed listFn rejects the whole pool and the run, so the absent
 * case cannot reach a sweep at all — the map does not rely on that.)
 */
async function listPerParent(ctx, {
  summaryKey, parent, parentCodes, parentsTotal, listFn,
  keyFields = ['Id'], seenKeyField = keyFields[0],
}) {
  const concurrency = config.concurrency || 4;
  ctx.setStage(`${summaryKey}:per-${parent}`);
  progress.setItemTotal(summaryKey, parentsTotal);
  progress.setItemDone(summaryKey, 0);
  const message = `Starting per-${parent} ${summaryKey} list fetch`;
  logger.info({ [`${parent}s`]: parentCodes.length, concurrency }, message);
  ctx.emitLog('info', message, { [`${parent}s`]: parentCodes.length, concurrency });

  const pickKey = firstPresentKey(keyFields);
  let skippedMissingKey = 0;
  const entries = [];
  const seenByParent = new Map();
  const perParent = await createPool(concurrency, summaryKey, async (code) => {
    const list = await listFn(code);
    let seen = [];
    for (const item of list || []) {
      const row = item && typeof item === 'object' ? item : {};
      if (isMissingKey(row[seenKeyField])) seen = null;
      else if (seen) seen.push(row[seenKeyField]);
      const key = pickKey(row);
      if (!key) { skippedMissingKey += 1; continue; }
      const number = pickNumber(row);
      if (number != null) entries.push({ key, number });
    }
    seenByParent.set(code, seen);
    progress.incItem(summaryKey, 1);
    return list?.length || 0;
  }, logProgressEvery(summaryKey, 10, `Per-${parent} list progress`))(parentCodes);

  const total = perParent.reduce((a, b) => a + (Number(b) || 0), 0);
  return { total, entries, skippedMissingKey, seenByParent };
}

/**
 * Mark documents KashFlow no longer lists under their parent as missing, then
 * soft-deleted after the grace window (see sweepMissing). KashFlow deletes a
 * quote outright when it is converted to an invoice, so without this a
 * converted quote stays live in the mirror forever.
 *
 * Only parents whose listing succeeded and accounted for every row are swept.
 * A parent that legitimately lists nothing IS swept — a customer whose only
 * quote was converted lists nothing, and that is the case this exists for —
 * but only when the run listed at least one document overall. Every parent
 * coming back empty is far likelier to be KashFlow failing (or a payload shape
 * normalizeList does not recognise) than the whole collection vanishing, so
 * that skips the sweep entirely. The grace window covers the rest.
 *
 * @returns {Promise<{pending: number, softDeleted: number, sweptParents: number}>}
 */
async function sweepMissingPerParent(ctx, { model, noun, parent, scopeField, keyField = 'Id', graceMs, listed }) {
  const { summaryKey } = describeEntity(model);
  const result = { pending: 0, softDeleted: 0, sweptParents: 0 };
  const { total, seenByParent } = listed;
  if (!total) {
    logger.warn({ [summaryKey]: 0 }, `No ${summaryKey} listed for any ${parent}; skipping missing-${noun} sweep`);
    ctx.emitLog('warn', `No ${summaryKey} listed for any ${parent}; skipping missing-${noun} sweep`);
    return result;
  }
  ctx.setStage(`${summaryKey}:sweep`);
  const now = new Date();
  const parents = [...seenByParent.entries()].filter(([code, seen]) => Array.isArray(seen) && !isMissingKey(code));
  const skipped = seenByParent.size - parents.length;
  await createPool(config.concurrency || 4, `${summaryKey}:sweep`, async ([code, seen]) => {
    const swept = await sweepMissing({
      model, scope: { [scopeField]: code }, keyField, seen, now, graceMs, allowEmpty: true,
    });
    result.pending += swept.pending;
    result.softDeleted += swept.softDeleted;
    result.sweptParents += 1;
  })(parents);

  const label = `${noun[0].toUpperCase()}${noun.slice(1)}s`;
  if (skipped > 0) {
    logger.warn({ [`${parent}s`]: skipped }, `Skipped missing-${noun} sweep for ${parent}s with unkeyed rows`);
  }
  if (result.pending > 0) {
    logger.info({ pending: result.pending }, `${label} absent from KashFlow; awaiting grace window`);
    ctx.emitLog('info', `${label} absent from KashFlow; awaiting grace window`, { count: result.pending });
  }
  if (result.softDeleted > 0) {
    logger.info({ softDeleted: result.softDeleted }, `Soft-deleted ${summaryKey} no longer in KashFlow`);
    ctx.emitLog('info', `Soft-deleted ${summaryKey} no longer in KashFlow`, { count: result.softDeleted });
  }
  return result;
}

/**
 * A document pipeline (invoices, quotes, purchases): list per parent, then
 * fetch and upsert each document's detail.
 *
 * `sweep` ({ scopeField, keyField, graceMs }) additionally soft-deletes
 * documents the parent no longer lists — see sweepMissingPerParent. Its
 * keyField (default: the model's keyField) must be one every list row
 * carries. Its tallies are handed to `onSwept`.
 *
 * @returns {Promise<number>} documents listed
 */
async function syncDocuments(ctx, {
  mongoEnabled, model, noun,
  parent, parentCodes, parentsTotal, listFn, getFn, prepare, onListed, sweep, onSwept,
}) {
  const { summaryKey, keyFields } = describeEntity(model);
  const seenKeyField = sweep?.keyField ?? keyFields[0];
  const listed = await listPerParent(ctx, { summaryKey, parent, parentCodes, parentsTotal, listFn, keyFields, seenKeyField });
  if (onListed) onListed(listed);
  const { total, entries, skippedMissingKey } = listed;

  if (mongoEnabled && entries.length > 0) {
    const detailConcurrency = config.detailConcurrency || 8;
    ctx.setStage(`${summaryKey}:details`);
    logger.info({ count: entries.length, concurrency: detailConcurrency }, `Starting ${noun} detail fanout`);
    ctx.emitLog('info', `Starting ${noun} detail fanout`, { count: entries.length, concurrency: detailConcurrency });
    await upsertDetails(ctx, {
      model, noun,
      items: entries,
      concurrency: detailConcurrency,
      fetchDetail: ({ number }) => getFn(number),
      resolveKey: (_full, { key }) => key,
      prepare,
      stampDetailSyncedAt: true,
      logContext: ({ key, number }) => ({ [`${noun}Number`]: number, [`${noun}${key.keyField}`]: key.keyValue }),
      progressLogLabel: `${noun}Details`,
    });
  }
  if (mongoEnabled && sweep) {
    const swept = await sweepMissingPerParent(ctx, { model, noun, parent, ...sweep, keyField: seenKeyField, listed });
    if (onSwept) onSwept(swept);
  }
  if (skippedMissingKey > 0) {
    const message = `Skipped ${noun} upserts with no ${keyFields.join('/')}`;
    logger.warn({ skippedMissingKey }, message);
    ctx.emitLog('warn', message, { count: skippedMissingKey });
  }
  logger.info({ [`${summaryKey}Count`]: total }, `Fetched ${summaryKey} (per ${parent})`);
  return total;
}

/**
 * Purchases need two things the other document pipelines don't: a check for
 * detail responses with no LineItems, and a SupplierId backfill.
 */
async function syncPurchases(ctx, kf, { mongoEnabled, suppliers, supplierCodes, onSwept }) {
  // KashFlow stopped returning SupplierId on purchase details (~May 2026;
  // SupplierCode remains). Backfill it from the suppliers list so
  // downstream consumers (CIS dashboard, returns) can keep joining on it.
  const supplierIdByCode = new Map();
  for (const s of suppliers || []) {
    const sid = pickId(s);
    const scode = pickCode(s);
    if (sid != null && scode) supplierIdByCode.set(String(scode).trim().toUpperCase(), sid);
  }
  let supplierIdBackfilled = 0;
  let noLineItems = 0;
  let listedWithNumber = 0;

  const total = await syncDocuments(ctx, {
    mongoEnabled, model: Purchase, noun: 'purchase',
    parent: 'supplier', parentCodes: supplierCodes, parentsTotal: (suppliers || []).length,
    listFn: (code) => kf.purchases.listAll({ perpage: 200, supplierCode: code }),
    getFn: (number) => kf.purchases.get(number),
    // A purchase is a financial record and is rarely deleted, but a deleted
    // one must not stay live in the mirror. Purchases key on Id, but the sweep
    // checks Number, which every list row carries (the detail fetch needs it).
    sweep: { scopeField: 'SupplierCode', keyField: 'Number', graceMs: config.purchaseSweepGraceMs },
    onSwept,
    onListed:({ total: listed, entries, skippedMissingKey }) => {
      listedWithNumber = entries.length;
      logger.info({ purchasesListTotal: listed, purchasesWithNumber: entries.length, purchasesSkippedMissingId: skippedMissingKey, purchasesMissingNumber: listed - entries.length - skippedMissingKey }, 'Purchase Phase 1 summary');
      ctx.emitLog('info', 'Purchase Phase 1 summary', { listed, withNumber: entries.length, missingId: skippedMissingKey });
    },
    prepare: (full, { key, number }) => {
      const id = key.keyValue;
      if (!Array.isArray(full.LineItems) || full.LineItems.length === 0) {
        noLineItems += 1;
        const paymentLinesCount = Array.isArray(full.PaymentLines) ? full.PaymentLines.length : 0;
        logger.warn({ purchaseNumber: number, purchaseId: id, paymentLinesCount }, 'Purchase detail returned 0 LineItems');
      }
      if ((full.SupplierId == null || full.SupplierId === '') && full.SupplierCode) {
        const sid = supplierIdByCode.get(String(full.SupplierCode).trim().toUpperCase());
        if (sid != null) { full.SupplierId = sid; supplierIdBackfilled += 1; }
      }
    },
  });

  if (supplierIdBackfilled > 0) {
    logger.info({ purchasesSupplierIdBackfilled: supplierIdBackfilled }, 'Backfilled SupplierId from SupplierCode on purchase details');
    ctx.emitLog('info', 'Backfilled SupplierId from SupplierCode', { purchasesSupplierIdBackfilled: supplierIdBackfilled });
  }
  if (noLineItems > 0) {
    logger.warn({ purchasesDetailNoLineItems: noLineItems, total: listedWithNumber }, 'Some purchase detail responses had 0 LineItems');
    ctx.emitLog('warn', 'Some purchase detail responses had 0 LineItems', { purchasesDetailNoLineItems: noLineItems });
  }
  return total;
}

/**
 * All six detail pipelines, run concurrently. Within each document pipeline,
 * phase 1 (list per parent) runs first and feeds phase 2 (details).
 *
 * @returns {Promise<{invoicesTotal: number, quotesTotal: number, quotesSoftDeleted: number,
 *   invoicesSoftDeleted: number, projectsSoftDeleted: number, purchasesTotal: number,
 *   purchasesSoftDeleted: number}>}
 */
async function runDetailPhases(ctx, kf, { mongoEnabled, lists, projectListing, customerCodes, supplierCodes }) {
  const { customers, suppliers, projects } = lists;
  const concurrency = config.concurrency || 4;
  const detailConcurrency = config.detailConcurrency || 8;
  const projectNumbers = (projects || []).map(pickNumber).filter((x) => x != null);
  let quotesSoftDeleted = 0;
  let invoicesSoftDeleted = 0;
  let projectsSoftDeleted = 0;
  let purchasesSoftDeleted = 0;

  const [, , , invoicesTotal, quotesTotal, purchasesTotal] = await Promise.all([
    syncParentDetails(ctx, {
      mongoEnabled, keys: customerCodes, model: Customer, noun: 'customer',
      concurrency, tolerateErrors: false, logContext: (code) => ({ customerCode: code }),
      fetchDetail: (code) => kf.customers.get(code),
      resolveKey: (full) => { const id = pickId(full); return id == null ? null : { keyField: 'Id', keyValue: id }; },
    }),
    syncParentDetails(ctx, {
      mongoEnabled, keys: supplierCodes, model: Supplier, noun: 'supplier',
      concurrency, tolerateErrors: false, logContext: (code) => ({ supplierCode: code }),
      fetchDetail: (code) => kf.suppliers.get(code),
      resolveKey: (full) => { const id = pickId(full); return id == null ? null : { keyField: 'Id', keyValue: id }; },
    }),
    syncParentDetails(ctx, {
      mongoEnabled, keys: projectNumbers, skippedTotal: (projects || []).length,
      model: Project, noun: 'project',
      concurrency: detailConcurrency, logContext: (number) => ({ projectNumber: number }),
      fetchDetail: (number) => kf.projects.get(number),
      resolveKey: (full, number) => {
        const id = pickId(full);
        return id != null ? { keyField: 'Id', keyValue: id } : { keyField: 'Number', keyValue: number };
      },
    }).then(async () => {
      logger.info({ projectsCount: projects?.length || 0 }, 'Fetched projects');
      if (!mongoEnabled || !projectListing) return;
      // KashFlow can delete a project outright. Only customers whose listing
      // came back in full are swept; see listProjects.
      const swept = await sweepMissingPerParent(ctx, {
        model: Project, noun: 'project', parent: 'customer',
        scopeField: 'CustomerCode', keyField: 'Number', graceMs: config.projectSweepGraceMs,
        listed: { total: projectListing.fromCustomers, seenByParent: projectListing.seenByCustomer },
      });
      projectsSoftDeleted = swept.softDeleted;
    }),
    syncDocuments(ctx, {
      mongoEnabled, model: Invoice, noun: 'invoice',
      parent: 'customer', parentCodes: customerCodes, parentsTotal: (customers || []).length,
      listFn: (code) => kf.invoices.listAll({ perpage: 200, customerCode: code }),
      getFn: (number) => kf.invoices.get(number),
      // Invoices are rarely deleted in KashFlow, but a deleted one must not
      // stay live in the mirror. Checked on Number, which every row has.
      sweep: { scopeField: 'CustomerCode', keyField: 'Number', graceMs: config.invoiceSweepGraceMs },
      onSwept: (swept) => { invoicesSoftDeleted = swept.softDeleted; },
    }),
    syncDocuments(ctx, {
      mongoEnabled, model: Quote, noun: 'quote',
      parent: 'customer', parentCodes: customerCodes, parentsTotal: (customers || []).length,
      listFn: (code) => kf.quotes.listAll({ perpage: 200, customerCode: code }),
      getFn: (number) => kf.quotes.get(number),
      // KashFlow deletes a quote when it is converted to an invoice. Quote
      // list rows carry no Id, so the sweep checks Number, which they all have.
      sweep: { scopeField: 'CustomerCode', keyField: 'Number', graceMs: config.quoteSweepGraceMs },
      onSwept: (swept) => { quotesSoftDeleted = swept.softDeleted; },
    }),
    syncPurchases(ctx, kf, {
      mongoEnabled, suppliers, supplierCodes,
      onSwept: (swept) => { purchasesSoftDeleted = swept.softDeleted; },
    }),
  ]);
  return {
    invoicesTotal, quotesTotal, quotesSoftDeleted, invoicesSoftDeleted, projectsSoftDeleted,
    purchasesTotal, purchasesSoftDeleted,
  };
}

/** Parent codes compared loosely: KashFlow pads and cases them inconsistently. */
const normaliseCode = (code) => String(code ?? '').trim().toUpperCase();

// More orphaned parent codes than this in one run is far likelier to be a
// code-format mismatch than a spate of deletions, so the orphan sweep stands
// down rather than flag a large share of the mirror.
const MAX_ORPHAN_CODES = 5;

/**
 * Sweep parents (customers, suppliers) deleted from KashFlow, and the
 * documents left behind by them.
 *
 * The per-parent sweeps (quotes, invoices, projects, purchases) only visit
 * parents KashFlow still lists, so a deleted parent's documents were never
 * checked: project 41301 "Test Job" belonged to TEST01, deleted along with it.
 * Here:
 *
 *  - parents: the parent list is complete (it pages, and a failure fails the
 *    run), so any stored parent whose Code it no longer returns is missing. A
 *    stored parent with a blank Code is never swept.
 *  - orphans: stored documents whose `codeField` matches no listed parent
 *    (compared trimmed and case-insensitively) are missing too — swept per code
 *    with an empty `seen`, each with its own grace window. Stands down when
 *    more than MAX_ORPHAN_CODES codes are orphaned at once.
 *
 * Both use missingSince then deletedAt after the grace window, as every sweep
 * does, and a parent that comes back has both cleared.
 *
 * @returns {Promise<{softDeleted: number, orphansSoftDeleted: Object<string, number>}>}
 */
async function sweepDeletedParents(ctx, { model, noun, rows, graceMs, codeField, documents }) {
  const result = { softDeleted: 0, orphansSoftDeleted: Object.fromEntries(documents.map((d) => [d.key, 0])) };
  const Noun = `${noun[0].toUpperCase()}${noun.slice(1)}`;
  const codes = (rows || []).map(pickCode).filter((c) => !isMissingKey(c));
  if (!codes.length) {
    logger.warn(`${Noun} list has no codes; skipping the deleted-${noun} sweep`);
    return result;
  }
  ctx.setStage(`${noun}s:sweep`);
  const now = new Date();

  const swept = await sweepMissing({
    // '' keeps a stored parent with a blank Code out of it: it can't be checked.
    model, keyField: 'Code', seen: [...codes, ''], now, graceMs, wholeCollection: true,
  });
  result.softDeleted = swept.softDeleted;
  if (swept.pending > 0) {
    logger.info({ pending: swept.pending }, `${Noun}s absent from KashFlow; awaiting grace window`);
    ctx.emitLog('info', `${Noun}s absent from KashFlow; awaiting grace window`, { count: swept.pending });
  }
  if (swept.softDeleted > 0) {
    logger.info({ softDeleted: swept.softDeleted }, `Soft-deleted ${noun}s no longer in KashFlow`);
    ctx.emitLog('info', `Soft-deleted ${noun}s no longer in KashFlow`, { count: swept.softDeleted });
  }

  const listed = new Set(codes.map(normaliseCode));
  const orphanCodes = new Map();
  for (const doc of documents) {
    const stored = await doc.model.distinct(codeField, { deletedAt: null });
    orphanCodes.set(doc, (stored || []).filter((c) => !isMissingKey(c) && !listed.has(normaliseCode(c))));
  }
  const distinctOrphans = new Set([...orphanCodes.values()].flat().map(normaliseCode));
  if (distinctOrphans.size === 0) return result;
  if (distinctOrphans.size > MAX_ORPHAN_CODES) {
    logger.warn({ orphanCodes: [...distinctOrphans] }, `Too many unknown ${noun} codes at once; skipping the orphaned-document sweep`);
    ctx.emitLog('warn', `Too many unknown ${noun} codes at once; skipping the orphaned-document sweep`, { count: distinctOrphans.size });
    return result;
  }
  logger.info({ orphanCodes: [...distinctOrphans] }, `Sweeping documents of ${noun}s no longer in KashFlow`);
  for (const [doc, codesForDoc] of orphanCodes) {
    for (const code of codesForDoc) {
      const s = await sweepMissing({
        model: doc.model, scope: { [codeField]: code }, keyField: 'Number', seen: [], now, graceMs: doc.graceMs, allowEmpty: true,
      });
      result.orphansSoftDeleted[doc.key] += s.softDeleted;
      if (s.pending > 0) {
        ctx.emitLog('info', `${doc.key[0].toUpperCase()}${doc.key.slice(1)} of a deleted ${noun}; awaiting grace window`, { [`${noun}Code`]: code, count: s.pending });
      }
    }
  }
  return result;
}

/**
 * Customers deleted from KashFlow, and their quotes, invoices and projects.
 * See sweepDeletedParents.
 *
 * @returns {Promise<{customersSoftDeleted: number, orphansSoftDeleted: {quotes: number, invoices: number, projects: number}}>}
 */
async function sweepDeletedCustomers(ctx, { customers }) {
  const { softDeleted, orphansSoftDeleted } = await sweepDeletedParents(ctx, {
    model: Customer, noun: 'customer', rows: customers, graceMs: config.customerSweepGraceMs, codeField: 'CustomerCode',
    documents: [
      { model: Quote, key: 'quotes', graceMs: config.quoteSweepGraceMs },
      { model: Invoice, key: 'invoices', graceMs: config.invoiceSweepGraceMs },
      { model: Project, key: 'projects', graceMs: config.projectSweepGraceMs },
    ],
  });
  return { customersSoftDeleted: softDeleted, orphansSoftDeleted };
}

/**
 * Suppliers deleted from KashFlow, and their purchases, exactly as for
 * customers: the per-supplier purchase sweep only visits suppliers KashFlow
 * still lists, so a deleted supplier's purchases would otherwise stay live.
 * See sweepDeletedParents.
 *
 * @returns {Promise<{suppliersSoftDeleted: number, orphansSoftDeleted: {purchases: number}}>}
 */
async function sweepDeletedSuppliers(ctx, { suppliers }) {
  const { softDeleted, orphansSoftDeleted } = await sweepDeletedParents(ctx, {
    model: Supplier, noun: 'supplier', rows: suppliers, graceMs: config.supplierSweepGraceMs, codeField: 'SupplierCode',
    documents: [{ model: Purchase, key: 'purchases', graceMs: config.purchaseSweepGraceMs }],
  });
  return { suppliersSoftDeleted: softDeleted, orphansSoftDeleted };
}

// ── Run ──────────────────────────────────────────────────────────────────────

/** Authenticate and prove KashFlow connectivity by fetching one customer. */
async function connectKashflow(ctx) {
  ctx.setStage('kashflow:auth');
  const kf = await createClient();
  logger.info('Starting KashFlow admin sync (Node.js)');
  ctx.emitLog('info', 'Starting KashFlow admin sync');

  ctx.setStage('kashflow:probe');
  try {
    await kf.customers.list({ perpage: 1 });
    logger.info('KashFlow connectivity check ok');
    ctx.emitLog('info', 'KashFlow connectivity check ok');
  } catch (probeErr) {
    logger.error({ status: probeErr.response?.status, message: probeErr.message, data: probeErr.response?.data }, 'KashFlow connectivity probe failed');
    ctx.emitLog('error', 'KashFlow connectivity probe failed', { status: probeErr?.response?.status || null, message: probeErr?.message || null });
    throw probeErr;
  }
  return kf;
}

/**
 * Connect the optional MongoDB sink. Without it the run is fetch-only.
 * @returns {Promise<boolean>} whether Mongo is enabled for this run
 */
async function connectMongoSink(ctx) {
  if (!isMongooseEnabled()) {
    logger.warn('MongoDB not configured; running in fetch-only mode (no upserts)');
    ctx.emitLog('warn', 'Mongo not configured; running in fetch-only mode');
    return false;
  }
  ctx.setStage('mongo:connect');
  await connectMongoose();
  await ensureKashflowIndexes(mongoose.connection.db);
  ctx.auditCol = mongoose.connection.db.collection('audit_log');
  ctx.emitLog('info', 'Mongo connected');
  return true;
}

/**
 * `counts.bankTransactions` must be what is STORED, not what was fetched.
 *
 * Every other entry in `counts` is a fetch tally and that is harmless, because
 * those fetches are all-or-nothing for the run. Bank transactions are fetched
 * per account and a single account is allowed to fail, so the fetch tally drops
 * by that account's whole ledger while the collection is untouched. Downstream,
 * `summariseRunChanges` diffs consecutive runs' counts, so on 2026-08-16 a
 * 611594 timeout published "bankTransactions 13955 → 5522 (-8433)" on an
 * emerald *Completed* embed, then "+8433" an hour later when the next fetch
 * succeeded — two alerts describing mass deletion and recovery, neither of
 * which happened. The stored count is stable across a partial fetch, which is
 * exactly the property the alert needs.
 *
 * @returns {Promise<number|null>} null when it could not be counted
 */
async function countStoredBankTransactions(mongoEnabled) {
  if (!mongoEnabled || !BankTransaction) return null;
  try {
    return await BankTransaction.countDocuments({ deletedAt: null });
  } catch (e) {
    // The caller falls back to the fetch tally rather than losing the field.
    logger.warn({ err: e.message }, 'Failed to count stored bank transactions');
    return null;
  }
}

function buildCounts(lists, {
  bank, bankTransactionsStored, bankReconciliationsTotal, invoicesTotal, quotesTotal, purchasesTotal,
  quotesSoftDeleted = 0, invoicesSoftDeleted = 0, projectsSoftDeleted = 0, customersSoftDeleted = 0,
  purchasesSoftDeleted = 0, suppliersSoftDeleted = 0,
}) {
  const n = (key) => lists[key]?.length || 0;
  return {
    customers: n('customers'),
    customersSoftDeleted,
    suppliers: n('suppliers'),
    suppliersSoftDeleted,
    projects: n('projects'),
    projectsSoftDeleted,
    nominals: n('nominals'),
    vatRates: n('vatRates'),
    bankAccounts: n('bankAccounts'),
    bankTransactions: bankTransactionsStored ?? bank.fetched,
    bankTransactionsFetched: bank.fetched,
    bankTransactionsSoftDeleted: bank.softDeleted,
    bankReconciliations: bankReconciliationsTotal,
    journals: n('journals'),
    products: n('products'),
    purchaseOrders: n('purchaseOrders'),
    quoteCategories: n('quoteCategories'),
    purchaseOrderCategories: n('purchaseOrderCategories'),
    currencies: n('currencies'),
    countries: n('countries'),
    accountingPeriods: n('accountingPeriods'),
    vatReturns: n('vatReturns'),
    paymentMethods: n('paymentMethods'),
    invoices: invoicesTotal,
    invoicesSoftDeleted,
    quotes: quotesTotal,
    quotesSoftDeleted,
    purchases: purchasesTotal,
    purchasesSoftDeleted,
  };
}

async function run(options = {}) {
  const runId = options?.runId ? String(options.runId) : null;
  const recordLog = typeof options?.recordLog === 'function' ? options.recordLog : null;
  const start = Date.now();
  const ctx = createRunContext({ runId, recordLog });

  const heartbeat = setInterval(() => {
    logger.info({ stage: ctx.stage, uptimeMs: Date.now() - start }, 'Sync heartbeat');
  }, 5000);
  // Don’t keep the process alive just for the heartbeat timer.
  try { heartbeat.unref?.(); } catch {}

  try {
    const kf = await connectKashflow(ctx);
    const mongoEnabled = await connectMongoSink(ctx);

    ctx.setStage('fetch:lists');
    // Collects the count-keys whose KashFlow list fetch failed this run. A failed
    // fetch is caught and turned into an empty array so the run continues, but
    // empty-from-failure is NOT the same as genuinely-empty: without this set
    // the two are indistinguishable downstream, and a transient failure reads as a
    // collection dropping to zero — a phantom "-40" data-loss delta on Discord.
    // The client already retries KashFlow's SQL timeout for every request; this
    // covers whatever transient failure survives that (network blips, 5xx, an
    // exhausted retry). The count carry-forward keyed off this set (see
    // carryForwardFailedCounts) is what keeps such a run from reporting a delta.
    const failedFetches = new Set();
    const { lists, projectListing } = await fetchLists(kf, failedFetches);

    // Bank transactions and reconciliations are fetched per bank account, and
    // both phases are gated on a non-empty bankAccounts list. So when the
    // bankAccounts fetch fails, those two never run and their counts read as 0
    // for reasons that have nothing to do with KashFlow's actual data — the same
    // phantom-delta trap. Mark them failed too so their counts are carried
    // forward rather than reported as a drop.
    if (failedFetches.has('bankAccounts')) {
      failedFetches.add('bankTransactions');
      failedFetches.add('bankReconciliations');
    }

    const customerCodes = (lists.customers || []).map(pickCode).filter((x) => !isMissingKey(x));
    const supplierCodes = (lists.suppliers || []).map(pickCode).filter((x) => !isMissingKey(x));
    ctx.emitLog('info', 'Fetched KashFlow lists', Object.fromEntries(
      Object.entries(lists).map(([key, rows]) => [key, rows?.length || 0]),
    ));

    if (mongoEnabled) await upsertListPhase(ctx, lists);

    const hasBankAccounts = mongoEnabled && lists.bankAccounts?.length > 0;
    const bank = hasBankAccounts
      ? await syncBankTransactions(ctx, kf, lists.bankAccounts)
      : { fetched: 0, softDeleted: 0, failures: [] };
    // BankReconciliation is null when built against hcs-schemas < 2.1.0 — the
    // dependency is a branch tip, so that is a real possibility rather than a
    // theoretical one. Skipping leaves every other entity syncing normally.
    const bankReconciliationsTotal = hasBankAccounts && BankReconciliation
      ? await syncBankReconciliations(ctx, kf, lists.bankAccounts)
      : 0;

    const {
      invoicesTotal, quotesTotal, quotesSoftDeleted, invoicesSoftDeleted, projectsSoftDeleted,
      purchasesTotal, purchasesSoftDeleted,
    } = await runDetailPhases(ctx, kf, {
      mongoEnabled, lists, projectListing, customerCodes, supplierCodes,
    });
    const deletedCustomers = mongoEnabled
      ? await sweepDeletedCustomers(ctx, { customers: lists.customers })
      : { customersSoftDeleted: 0, orphansSoftDeleted: { quotes: 0, invoices: 0, projects: 0 } };
    const deletedSuppliers = mongoEnabled
      ? await sweepDeletedSuppliers(ctx, { suppliers: lists.suppliers })
      : { suppliersSoftDeleted: 0, orphansSoftDeleted: { purchases: 0 } };
    const bankTransactionsStored = await countStoredBankTransactions(mongoEnabled);

    progress.setItemTotal('nominals', (lists.nominals || []).length);
    progress.setItemDone('nominals', (lists.nominals || []).length);
    logger.info({ nominalsCount: lists.nominals?.length || 0 }, 'Fetched nominals');
    ctx.emitLog('info', 'Fetched transactional items', { invoices: invoicesTotal ?? 0, quotes: quotesTotal ?? 0, purchases: purchasesTotal ?? 0 });
    const counts = buildCounts(lists, {
      bank, bankTransactionsStored, bankReconciliationsTotal, invoicesTotal, quotesTotal, purchasesTotal,
      quotesSoftDeleted: quotesSoftDeleted + deletedCustomers.orphansSoftDeleted.quotes,
      invoicesSoftDeleted: invoicesSoftDeleted + deletedCustomers.orphansSoftDeleted.invoices,
      projectsSoftDeleted: projectsSoftDeleted + deletedCustomers.orphansSoftDeleted.projects,
      customersSoftDeleted: deletedCustomers.customersSoftDeleted,
      purchasesSoftDeleted: purchasesSoftDeleted + deletedSuppliers.orphansSoftDeleted.purchases,
      suppliersSoftDeleted: deletedSuppliers.suppliersSoftDeleted,
    });
    // Runs after every write, so it sees what this run stored. Skipped in
    // fetch-only mode: with nothing stored there is nothing to compare.
    let freshness = null;
    if (mongoEnabled) {
      ctx.setStage('freshness');
      try {
        freshness = await checkFreshness(ctx, kf, {
          models: { Quote, Invoice, Project, Purchase },
          threshold: config.freshnessGapThreshold,
        });
      } catch (e) {
        // checkFreshness never throws by design; belt and braces, as a
        // monitoring check must not be the thing that fails a run.
        ctx.emitLog('warn', 'Freshness check failed', { message: e?.message || null });
      }
    }
    ctx.setStage('finalising');
    logger.info({ counts, durationMs: Date.now() - start }, 'KashFlow admin sync (Node.js) finished');
    ctx.emitLog('success', 'Sync finished', { counts, durationMs: Date.now() - start });
    return {
      counts,
      mongo: mongoEnabled ? ctx.mongoSummary : null,
      mongoUpserts: mongoEnabled ? ctx.mongoDetails : null,
      // Accounts the run could not read. The run still resolves — one bad
      // account must not abort the other twenty entities — but the caller needs
      // this to alert, otherwise a partial run is indistinguishable from a
      // clean one at every level above the log.
      partial: { bankTransactions: bank.failures },
      // Count-keys whose list fetch failed this run (empty result came from an
      // error, not from KashFlow genuinely holding nothing). The caller carries
      // their previous counts forward so a transient failure is not reported as a
      // drop to zero. Includes bankTransactions/bankReconciliations when the
      // bankAccounts fetch they depend on failed.
      failedFetches: [...failedFetches],
      // Stored highest Number vs KashFlow's next free number per collection
      // (src/sync/freshness.js); null in fetch-only mode. Non-empty `stale` or
      // `unreadable` makes the run "completed with warnings".
      freshness,
    };
  } catch (err) {
    ctx.emitLog('error', 'Sync runner failed', { message: err?.message || null, status: err?.response?.status || null });
    throw err;
  } finally {
    try { clearInterval(heartbeat); } catch {}
  }
}

if (process.argv[1] && process.argv[1].endsWith('run.js')) {
  run().catch((err) => {
    logger.error({ err }, 'Sync failed');
    process.exitCode = 1;
  });
}

export default run;

// Named exports for unit testing of internal helpers
export {
  createPool,
  pickCode,
  pickNumber,
  pickId,
  isMissingKey,
  createSkipCounter,
  addMongoStats,
  carryForwardFailedCounts,
  listProjects,
  sweepDeletedCustomers,
  sweepDeletedSuppliers,
  CUSTOMER_PROJECTS_PERPAGE,
};
