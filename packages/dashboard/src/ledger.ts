/**
 * Investment Buddy ledger: the /transactions, /accounts and /spending pages
 * and their JSON API. Manual entry only. Reads and writes only the finance
 * store; never the market database. Logs nothing about amounts or payees.
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import { join } from 'node:path';
import {
  ACCOUNT_KINDS,
  CATEGORY_KINDS,
  CHANNELS,
  LedgerInputError,
  PERIOD_KINDS,
  SATURDAY,
  SOURCES,
  accountBalances,
  archiveAccount,
  asAction,
  bulkDeleteTransactions,
  bulkUpdateTransactions,
  customPeriod,
  deleteAccountMovingTo,
  filterTransactions,
  shiftCustom,
  spendingReportRange,
  TRANSACTION_FILTER_KINDS,
  type ReportPeriod,
  addAccount,
  addCategory,
  addTransaction,
  compareTransactionsDesc,
  deleteAccount,
  deleteCategory,
  deleteTransaction,
  isCalendarDate,
  isPeriodKind,
  isTransfer,
  isWeekStart,
  periodOf,
  readLedger,
  recategorise,
  shiftPeriod,
  signedAmount,
  spendingReport,
  totalsOf,
  updateAccount,
  updateCategory,
  updateTransaction,
  type Category,
  type Change,
  type FinanceStore,
  type Ledger,
  type NewTransactionInput,
  type Period,
  type Totals,
  type Transaction,
} from '@stock-buddy/finance';
import { dhakaToday, handle, money } from './investments.js';

export interface LedgerRouterOptions {
  store: FinanceStore;
  publicDir: string;
  /** Today's date in Asia/Dhaka, YYYY-MM-DD; injectable for tests. */
  today?: () => string;
  /** First day of the week, 0 Sunday to 6 Saturday; Saturday by default. */
  weekStartsOn?: number;
}

const PAGES = ['transactions', 'accounts', 'spending'] as const;

function round(value: number | null, places = 2): number | null {
  if (value === null) return null;
  const f = 10 ** places;
  return Math.round(value * f) / f;
}

function presentChange(c: Change) {
  return c.kind === 'pct' ? { kind: c.kind, pct: round(c.pct, 1) } : { kind: c.kind };
}

function presentTotals(t: Totals) {
  return {
    income: money(t.incomeMinor),
    expenses: money(t.expenseMinor),
    net: money(t.netMinor),
    savingsRatePct: round(t.savingsRatePct, 1),
    transfersIn: money(t.transferInMinor),
    transfersOut: money(t.transferOutMinor),
    count: t.count,
  };
}

function categoryLabel(c: Category | undefined, byId: Map<string, Category>): string | null {
  if (!c) return null;
  const parent = c.parentId ? byId.get(c.parentId) : undefined;
  return parent ? `${parent.name} / ${c.name}` : c.name;
}

function presentTransaction(tx: Transaction, ledger: Ledger, cats: Map<string, Category>) {
  const account = ledger.accounts.find((a) => a.id === tx.accountId);
  const category = tx.categoryId ? cats.get(tx.categoryId) : undefined;
  const transfer = isTransfer(tx, cats);
  const otherLeg = tx.transferId ? ledger.transactions.find((t) => t.transferId === tx.transferId && t.id !== tx.id) : undefined;
  return {
    id: tx.id,
    date: tx.date,
    time: tx.time,
    accountId: tx.accountId,
    accountName: account?.name ?? null,
    amount: money(tx.amountMinor),
    signed: money(signedAmount(tx)),
    direction: tx.direction,
    kind: transfer ? (tx.direction === 'out' ? 'transfer out' : 'transfer in') : tx.direction === 'in' ? 'income' : 'expense',
    categoryId: tx.categoryId,
    categoryName: categoryLabel(category, cats),
    transfer,
    transferId: tx.transferId,
    counterpartAccountName: otherLeg ? (ledger.accounts.find((a) => a.id === otherLeg.accountId)?.name ?? null) : null,
    payee: tx.payee,
    note: tx.note,
    channel: tx.channel,
    source: tx.source,
    tags: tx.tags,
  };
}

function presentPeriod(p: Period | ReportPeriod) {
  return { kind: p.kind, start: p.start, end: p.end };
}

function param(req: Request, name: string): string {
  const v = req.query[name];
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * The date range a list or report asks for: ?period=day|week|month|year&date=,
 * ?period=custom&from=&to= (any From and To), or ?period=all (optionally
 * bounded by from and to).
 */
function rangeOf(
  req: Request,
  today: string,
  weekStartsOn: number,
): { period: ReportPeriod | null; previous: ReportPeriod | null; next: ReportPeriod | null; from: string | null; to: string | null } {
  const kind = param(req, 'period') || 'month';
  if (kind === 'all') {
    const from = param(req, 'from') || null;
    const to = param(req, 'to') || null;
    if ((from && !isCalendarDate(from)) || (to && !isCalendarDate(to))) throw new LedgerInputError('from and to must be dates, YYYY-MM-DD');
    return { period: null, previous: null, next: null, from, to };
  }
  if (kind === 'custom') {
    const period = customPeriod(param(req, 'from'), param(req, 'to') || today);
    return { period, previous: shiftCustom(period, -1), next: shiftCustom(period, 1), from: period.start, to: period.end };
  }
  if (!isPeriodKind(kind)) throw new LedgerInputError(`period must be one of ${[...PERIOD_KINDS, 'custom', 'all'].join(', ')}`);
  const date = param(req, 'date') || today;
  if (!isCalendarDate(date)) throw new LedgerInputError('date must be YYYY-MM-DD');
  const period = periodOf(kind, date, weekStartsOn);
  return { period, previous: shiftPeriod(period, -1, weekStartsOn), next: shiftPeriod(period, 1, weekStartsOn), from: period.start, to: period.end };
}

function kindParam(req: Request): string {
  const kind = param(req, 'kind');
  if (kind && !(TRANSACTION_FILTER_KINDS as readonly string[]).includes(kind)) throw new LedgerInputError(`kind must be one of ${TRANSACTION_FILTER_KINDS.join(', ')}`);
  return kind;
}

function idList(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((id) => typeof id !== 'string')) throw new LedgerInputError('ids must be a list of transaction ids');
  return value as string[];
}

function errorHandler(err: unknown, _req: Request, res: Response, next: NextFunction): void {
  if (err instanceof LedgerInputError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  next(err);
}

export function createLedgerRouter(options: LedgerRouterOptions): Router {
  const router = Router();
  const store = options.store;
  const today = options.today ?? (() => dhakaToday());
  const weekStartsOn = isWeekStart(options.weekStartsOn) ? options.weekStartsOn : SATURDAY;

  for (const page of PAGES) {
    router.get(`/${page}`, (_req: Request, res: Response) => {
      res.sendFile(join(options.publicDir, `${page}.html`));
    });
  }

  router.get(
    '/api/ledger',
    handle(async (_req, res) => {
      const view = await readLedger(store);
      const { ledger } = view;
      const asOf = today();
      const cats = new Map(ledger.categories.map((c) => [c.id, c]));
      const balances = accountBalances(ledger, asOf);
      res.json({
        today: asOf,
        weekStartsOn,
        accounts: balances.map((b) => ({
          ...b.account,
          openingBalance: money(b.account.openingBalanceMinor),
          balance: money(b.balanceMinor),
          moneyIn: money(b.inMinor),
          moneyOut: money(b.outMinor),
          transactionCount: b.transactionCount,
          beforeOpening: b.beforeOpening,
          afterAsOf: b.afterAsOf,
        })),
        balanceTotal: money(balances.reduce((s, b) => s + b.balanceMinor, 0)),
        categories: ledger.categories
          .map((c) => ({
            ...c,
            label: categoryLabel(c, cats),
            used: ledger.transactions.filter((t) => t.categoryId === c.id).length,
          }))
          .sort((a, b) => CATEGORY_KINDS.indexOf(a.kind) - CATEGORY_KINDS.indexOf(b.kind) || (a.label! < b.label! ? -1 : 1)),
        categoriesSaved: view.categoriesSaved,
        transactionCount: ledger.transactions.length,
        options: { accountKinds: ACCOUNT_KINDS, categoryKinds: CATEGORY_KINDS, channels: CHANNELS, sources: SOURCES },
        sync: { waiting: view.read.sync.outbox, offline: view.read.sync.offline, lastError: view.read.sync.lastError, skippedLines: view.read.warnings.length },
      });
    }),
  );

  router.get(
    '/api/ledger/transactions',
    handle(async (req, res) => {
      const { ledger } = await readLedger(store);
      const cats = new Map(ledger.categories.map((c) => [c.id, c]));
      const range = rangeOf(req, today(), weekStartsOn);
      const rows = filterTransactions(ledger, {
        from: range.from,
        to: range.to,
        accountId: param(req, 'account'),
        categoryId: param(req, 'category'),
        kind: kindParam(req),
        source: param(req, 'source'),
        q: param(req, 'q'),
      }).sort(compareTransactionsDesc);
      res.json({
        period: range.period ? presentPeriod(range.period) : null,
        previous: range.previous ? presentPeriod(range.previous) : null,
        next: range.next ? presentPeriod(range.next) : null,
        from: range.from,
        to: range.to,
        totals: presentTotals(totalsOf(rows, ledger.categories)),
        transactions: rows.map((t) => presentTransaction(t, ledger, cats)),
      });
    }),
  );

  router.post(
    '/api/ledger/transactions',
    handle(async (req, res) => {
      const { result: rows, actionId } = await asAction(store, (s) => addTransaction(s, (req.body ?? {}) as NewTransactionInput));
      res.status(201).json({ ids: rows.map((r) => r.id), undo: actionId });
    }),
  );

  router.post(
    '/api/ledger/transactions/recategorise',
    handle(async (req, res) => {
      const body = (req.body ?? {}) as { ids?: unknown; categoryId?: unknown };
      if (!Array.isArray(body.ids) || body.ids.some((id) => typeof id !== 'string')) throw new LedgerInputError('ids must be a list of transaction ids');
      const categoryId = typeof body.categoryId === 'string' && body.categoryId !== '' ? body.categoryId : null;
      const { result: changed, actionId } = await asAction(store, (s) => recategorise(s, body.ids as string[], categoryId));
      res.json({ changed, undo: actionId });
    }),
  );

  router.post(
    '/api/ledger/transactions/bulk',
    handle(async (req, res) => {
      const body = (req.body ?? {}) as { ids?: unknown; set?: unknown };
      const set = (body.set && typeof body.set === 'object' ? body.set : {}) as Record<string, unknown>;
      const { result, actionId } = await asAction(store, (s) => bulkUpdateTransactions(s, idList(body.ids), set));
      res.json({ changed: result, undo: actionId });
    }),
  );

  router.post(
    '/api/ledger/transactions/bulk-delete',
    handle(async (req, res) => {
      const { result, actionId } = await asAction(store, (s) => bulkDeleteTransactions(s, idList((req.body ?? {}).ids)));
      res.json({ deleted: result, undo: actionId });
    }),
  );

  router.post(
    '/api/ledger/accounts/:id/archive',
    handle(async (req, res) => {
      const archived = (req.body ?? {}).archived !== false;
      const { actionId } = await asAction(store, (s) => archiveAccount(s, String(req.params.id), archived));
      res.json({ archived, undo: actionId });
    }),
  );

  router.put(
    '/api/ledger/transactions/:id',
    handle(async (req, res) => {
      const { result: rows, actionId } = await asAction(store, (s) => updateTransaction(s, String(req.params.id), req.body ?? {}));
      res.json({ ids: rows.map((r) => r.id), undo: actionId });
    }),
  );

  router.delete(
    '/api/ledger/transactions/:id',
    handle(async (req, res) => {
      const { result, actionId } = await asAction(store, (s) => deleteTransaction(s, String(req.params.id)));
      res.json({ deleted: result, undo: actionId });
    }),
  );

  router.post(
    '/api/ledger/accounts',
    handle(async (req, res) => {
      const { result, actionId } = await asAction(store, (s) => addAccount(s, req.body ?? {}));
      res.status(201).json({ id: result.id, undo: actionId });
    }),
  );

  router.put(
    '/api/ledger/accounts/:id',
    handle(async (req, res) => {
      const { result, actionId } = await asAction(store, (s) => updateAccount(s, String(req.params.id), req.body ?? {}));
      res.json({ id: result.id, undo: actionId });
    }),
  );

  router.delete(
    '/api/ledger/accounts/:id',
    handle(async (req, res) => {
      const moveTo = param(req, 'moveTo');
      const id = String(req.params.id);
      const { result, actionId } = await asAction(store, async (s) => {
        if (moveTo) return deleteAccountMovingTo(s, id, moveTo);
        await deleteAccount(s, id);
        return 0;
      });
      res.json({ deleted: 1, moved: result, undo: actionId });
    }),
  );

  router.post(
    '/api/ledger/categories',
    handle(async (req, res) => {
      const { result, actionId } = await asAction(store, (s) => addCategory(s, req.body ?? {}));
      res.status(201).json({ id: result.id, undo: actionId });
    }),
  );

  router.put(
    '/api/ledger/categories/:id',
    handle(async (req, res) => {
      const { result, actionId } = await asAction(store, (s) => updateCategory(s, String(req.params.id), req.body ?? {}));
      res.json({ id: result.id, undo: actionId });
    }),
  );

  router.delete(
    '/api/ledger/categories/:id',
    handle(async (req, res) => {
      const { actionId } = await asAction(store, (s) => deleteCategory(s, String(req.params.id)));
      res.json({ deleted: 1, undo: actionId });
    }),
  );

  router.get(
    '/api/spending',
    handle(async (req, res) => {
      const { ledger: full } = await readLedger(store);
      const kind = param(req, 'period') || 'month';
      // The filters narrow the transactions; the period is chosen by the report.
      const ledger = {
        ...full,
        transactions: filterTransactions(full, { accountId: param(req, 'account'), categoryId: param(req, 'category'), kind: kindParam(req), q: param(req, 'q') }),
      };
      let r;
      if (kind === 'custom') {
        r = spendingReportRange(ledger, param(req, 'from'), param(req, 'to') || today(), weekStartsOn);
      } else {
        if (!isPeriodKind(kind)) throw new LedgerInputError(`period must be one of ${[...PERIOD_KINDS, 'custom'].join(', ')}`);
        const date = param(req, 'date') || today();
        if (!isCalendarDate(date)) throw new LedgerInputError('date must be YYYY-MM-DD');
        r = spendingReport(ledger, kind, date, weekStartsOn);
      }
      const categoryLine = (c: (typeof r.expenseCategories)[number]) => ({
        categoryId: c.categoryId,
        name: c.name,
        parentName: c.parentName,
        amount: money(c.amountMinor),
        sharePct: round(c.sharePct, 1),
        previous: money(c.previousMinor),
        change: presentChange(c.change),
        count: c.count,
      });
      const growth = (g: (typeof r.biggestChanges.categories)[number]) => ({
        kind: g.kind,
        key: g.key,
        label: g.label,
        current: money(g.currentMinor),
        average: money(g.averageMinor),
        growth: money(g.growthMinor),
        change: presentChange(g.change),
      });
      res.json({
        today: today(),
        weekStartsOn,
        period: presentPeriod(r.period),
        previous: presentPeriod(r.previous),
        next: presentPeriod(r.next),
        totals: presentTotals(r.totals),
        previousTotals: presentTotals(r.previousTotals),
        expenseCategories: r.expenseCategories.map(categoryLine),
        incomeCategories: r.incomeCategories.map(categoryLine),
        topPayees: r.topPayees.map((p) => ({ payee: p.payee, amount: money(p.amountMinor), count: p.count })),
        series: {
          unit: r.series.unit,
          points: r.series.points.map((p) => ({ key: p.key, income: money(p.incomeMinor), expenses: money(p.expenseMinor) })),
        },
        biggestChanges: {
          lookback: r.biggestChanges.lookback,
          periods: r.biggestChanges.periods.map(presentPeriod),
          categories: r.biggestChanges.categories.map(growth),
          payees: r.biggestChanges.payees.map(growth),
        },
        empty: full.transactions.length === 0,
        filtered: ledger.transactions.length !== full.transactions.length,
      });
    }),
  );

  router.use('/api/ledger', errorHandler);
  router.use('/api/spending', errorHandler);
  return router;
}
