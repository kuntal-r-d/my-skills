/**
 * What the ledger pages show, computed from the ledger alone: account
 * balances, period totals, the spending report and its "biggest changes",
 * and net worth. Pure functions over integer minor units; tracking only, no
 * limits or warnings.
 */

import { sumMinor, type Minor } from '../money.js';
import { LedgerInputError, isCalendarDate, isTransfer, signedAmount, type Account, type Category, type Transaction } from './model.js';
import { addDays, addMonths } from '../holdings.js';
import { datesOf, inPeriod, periodOf, shiftPeriod, SATURDAY, type Period, type PeriodKind } from './periods.js';

export interface Ledger {
  accounts: Account[];
  categories: Category[];
  transactions: Transaction[];
}

function byId<T extends { id: string }>(items: readonly T[]): Map<string, T> {
  return new Map(items.map((i) => [i.id, i]));
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Newest first: date, then time, then id. */
export function compareTransactionsDesc(a: Transaction, b: Transaction): number {
  return cmp(b.date, a.date) || cmp(b.time ?? '', a.time ?? '') || cmp(b.id, a.id);
}

/** Each transaction once, by id (the first seen wins). */
function unique(transactions: readonly Transaction[]): Transaction[] {
  const seen = new Set<string>();
  const out: Transaction[] = [];
  for (const tx of transactions) {
    if (seen.has(tx.id)) continue;
    seen.add(tx.id);
    out.push(tx);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Balances
// ---------------------------------------------------------------------------

export interface AccountBalance {
  account: Account;
  balanceMinor: Minor;
  asOf: string;
  inMinor: Minor;
  outMinor: Minor;
  transactionCount: number;
  /** Dated before the opening date: already inside the opening balance, so not added. */
  beforeOpening: number;
  /** Dated after `asOf`: not yet in the balance. */
  afterAsOf: number;
}

/** Opening balance plus every signed transaction from the opening date to `asOf`. */
export function accountBalances(ledger: Ledger, asOf: string): AccountBalance[] {
  const transactions = unique(ledger.transactions);
  return ledger.accounts.map((account) => {
    let beforeOpening = 0;
    let afterAsOf = 0;
    const counted: Transaction[] = [];
    for (const tx of transactions) {
      if (tx.accountId !== account.id) continue;
      if (tx.date < account.openingDate) beforeOpening += 1;
      else if (tx.date > asOf) afterAsOf += 1;
      else counted.push(tx);
    }
    return {
      account,
      balanceMinor: sumMinor([account.openingBalanceMinor, ...counted.map(signedAmount)]),
      asOf,
      inMinor: sumMinor(counted.filter((t) => t.direction === 'in').map((t) => t.amountMinor)),
      outMinor: sumMinor(counted.filter((t) => t.direction === 'out').map((t) => t.amountMinor)),
      transactionCount: counted.length,
      beforeOpening,
      afterAsOf,
    };
  });
}

// ---------------------------------------------------------------------------
// Totals
// ---------------------------------------------------------------------------

export interface Totals {
  incomeMinor: Minor;
  expenseMinor: Minor;
  /** Income minus expenses. */
  netMinor: Minor;
  /** Net as a percentage of income; null when there is no income. */
  savingsRatePct: number | null;
  transferInMinor: Minor;
  transferOutMinor: Minor;
  /** Transactions counted, each once. */
  count: number;
}

type Bucket = 'income' | 'expense' | 'transferIn' | 'transferOut';

function bucketOf(tx: Transaction, cats: ReadonlyMap<string, Category>): Bucket {
  const transfer = isTransfer(tx, cats);
  if (tx.direction === 'in') return transfer ? 'transferIn' : 'income';
  return transfer ? 'transferOut' : 'expense';
}

/** Totals of the given transactions; transfers are kept apart from income and expense. */
export function totalsOf(transactions: readonly Transaction[], categories: readonly Category[]): Totals {
  const cats = byId(categories);
  const amounts: Record<Bucket, Minor[]> = { income: [], expense: [], transferIn: [], transferOut: [] };
  const list = unique(transactions);
  for (const tx of list) amounts[bucketOf(tx, cats)].push(tx.amountMinor);
  const incomeMinor = sumMinor(amounts.income);
  const expenseMinor = sumMinor(amounts.expense);
  const netMinor = incomeMinor - expenseMinor;
  return {
    incomeMinor,
    expenseMinor,
    netMinor,
    savingsRatePct: incomeMinor === 0 ? null : (netMinor / incomeMinor) * 100,
    transferInMinor: sumMinor(amounts.transferIn),
    transferOutMinor: sumMinor(amounts.transferOut),
    count: list.length,
  };
}

export function transactionsIn(transactions: readonly Transaction[], period: { start: string; end: string }): Transaction[] {
  return transactions.filter((t) => inPeriod(t.date, period));
}

/** A From and To chosen by hand, inclusive. */
export interface CustomPeriod {
  kind: 'custom';
  start: string;
  end: string;
}

export type ReportPeriod = Period | CustomPeriod;

/** Longest custom range accepted (about ten years). */
export const MAX_RANGE_DAYS = 3700;

export function rangeDays(p: { start: string; end: string }): number {
  return Math.round((Date.parse(`${p.end}T00:00:00Z`) - Date.parse(`${p.start}T00:00:00Z`)) / 86_400_000) + 1;
}

export function customPeriod(start: string, end: string): CustomPeriod {
  if (!isCalendarDate(start) || !isCalendarDate(end)) throw new LedgerInputError('from and to must be dates, YYYY-MM-DD');
  if (start > end) throw new LedgerInputError('from must not be after to');
  if (rangeDays({ start, end }) > MAX_RANGE_DAYS) throw new LedgerInputError('choose a range of at most ten years');
  return { kind: 'custom', start, end };
}

/** The range of the same length `steps` lengths away (negative is earlier). */
export function shiftCustom(p: CustomPeriod, steps: number): CustomPeriod {
  const n = rangeDays(p);
  return { kind: 'custom', start: addDays(p.start, n * steps), end: addDays(p.end, n * steps) };
}

export const TRANSACTION_FILTER_KINDS = ['income', 'expense', 'transfer'] as const;

export interface TransactionFilter {
  from?: string | null;
  to?: string | null;
  accountId?: string | null;
  /** A category id, or UNCATEGORISED_ID. */
  categoryId?: string | null;
  kind?: string | null;
  source?: string | null;
  /** Case-insensitive text in payee, note, tags, category or account name. */
  q?: string | null;
}

/** The transactions a list or report shows for a filter; every page filters the same way. */
export function filterTransactions(ledger: Ledger, f: TransactionFilter): Transaction[] {
  const cats = byId(ledger.categories);
  const accountNames = new Map(ledger.accounts.map((a) => [a.id, a.name.toLowerCase()]));
  const q = (f.q ?? '').trim().toLowerCase();
  const label = (id: string | null) => {
    const c = id ? cats.get(id) : undefined;
    if (!c) return '';
    const parent = c.parentId ? cats.get(c.parentId) : undefined;
    return parent ? `${parent.name} / ${c.name}` : c.name;
  };
  return ledger.transactions.filter((t) => {
    if (f.from && t.date < f.from) return false;
    if (f.to && t.date > f.to) return false;
    if (f.accountId && t.accountId !== f.accountId) return false;
    if (f.categoryId) {
      if (f.categoryId === UNCATEGORISED_ID ? t.categoryId && cats.has(t.categoryId) : t.categoryId !== f.categoryId) return false;
    }
    if (f.source && t.source !== f.source) return false;
    if (f.kind) {
      const b = bucketOf(t, cats);
      const kind = b === 'transferIn' || b === 'transferOut' ? 'transfer' : b;
      if (kind !== f.kind) return false;
    }
    if (q) {
      const hay = [t.payee, t.note, t.tags.join(' '), label(t.categoryId), accountNames.get(t.accountId) ?? ''].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

// ---------------------------------------------------------------------------
// Changes
// ---------------------------------------------------------------------------

/** A change against a baseline: a percentage, "new" when the baseline is zero, or none. */
export type Change = { kind: 'pct'; pct: number } | { kind: 'new' } | { kind: 'none' };

/** current against baseline; `baselineTimes` lets the baseline be an exact average (sum / times). */
export function changeOf(currentMinor: Minor, baselineSumMinor: Minor, baselineTimes = 1): Change {
  if (baselineSumMinor === 0) return currentMinor === 0 ? { kind: 'none' } : { kind: 'new' };
  return { kind: 'pct', pct: ((currentMinor * baselineTimes - baselineSumMinor) / baselineSumMinor) * 100 };
}

// ---------------------------------------------------------------------------
// The spending report
// ---------------------------------------------------------------------------

export const UNCATEGORISED_ID = 'uncategorised';
export const TOP_PAYEES = 10;
export const BIGGEST_CHANGES = 5;
export const CHANGE_LOOKBACK = 3;

export interface CategoryLine {
  categoryId: string;
  name: string;
  parentName: string | null;
  amountMinor: Minor;
  /** Share of the period's total for this kind (income or expenses), percent. */
  sharePct: number | null;
  previousMinor: Minor;
  change: Change;
  count: number;
}

export interface PayeeLine {
  payee: string;
  amountMinor: Minor;
  count: number;
}

export interface SeriesPoint {
  /** YYYY-MM-DD for a day, YYYY-MM for a month. */
  key: string;
  incomeMinor: Minor;
  expenseMinor: Minor;
}

export interface GrowthLine {
  kind: 'category' | 'payee';
  key: string;
  label: string;
  currentMinor: Minor;
  /** Average of the previous periods, rounded to a whole minor unit. */
  averageMinor: Minor;
  /** current minus that average, rounded to a whole minor unit. */
  growthMinor: Minor;
  change: Change;
}

export interface SpendingReport {
  period: ReportPeriod;
  previous: ReportPeriod;
  next: ReportPeriod;
  weekStartsOn: number;
  totals: Totals;
  previousTotals: Totals;
  expenseCategories: CategoryLine[];
  incomeCategories: CategoryLine[];
  topPayees: PayeeLine[];
  series: { unit: 'day' | 'month'; points: SeriesPoint[] };
  biggestChanges: { lookback: number; periods: ReportPeriod[]; categories: GrowthLine[]; payees: GrowthLine[] };
}

function payeeKey(payee: string): string {
  return payee.trim().toLowerCase().replace(/\s+/g, ' ');
}

interface Sums {
  amount: Map<string, Minor>;
  count: Map<string, number>;
}

function add(sums: Sums, key: string, amount: Minor): void {
  sums.amount.set(key, (sums.amount.get(key) ?? 0) + amount);
  sums.count.set(key, (sums.count.get(key) ?? 0) + 1);
}

function emptySums(): Sums {
  return { amount: new Map(), count: new Map() };
}

/** Sums by category (per bucket) and by payee (expenses only) for one period. */
function sumsOf(transactions: readonly Transaction[], cats: ReadonlyMap<string, Category>) {
  const expense = emptySums();
  const income = emptySums();
  const payees = emptySums();
  const payeeLabels = new Map<string, Transaction>();
  for (const tx of transactions) {
    const bucket = bucketOf(tx, cats);
    if (bucket !== 'income' && bucket !== 'expense') continue;
    const catKey = tx.categoryId && cats.has(tx.categoryId) ? tx.categoryId : UNCATEGORISED_ID;
    add(bucket === 'income' ? income : expense, catKey, tx.amountMinor);
    if (bucket === 'expense' && tx.payee.trim()) {
      const key = payeeKey(tx.payee);
      add(payees, key, tx.amountMinor);
      // The label is the spelling on the newest transaction.
      const held = payeeLabels.get(key);
      if (!held || compareTransactionsDesc(tx, held) < 0) payeeLabels.set(key, tx);
    }
  }
  return { expense, income, payees, payeeLabels };
}

function categoryName(id: string, cats: ReadonlyMap<string, Category>): { name: string; parentName: string | null } {
  if (id === UNCATEGORISED_ID) return { name: 'Uncategorised', parentName: null };
  const c = cats.get(id);
  if (!c) return { name: 'Uncategorised', parentName: null };
  const parent = c.parentId ? cats.get(c.parentId) : undefined;
  return { name: c.name, parentName: parent?.name ?? null };
}

function categoryLines(current: Sums, previous: Sums, total: Minor, cats: ReadonlyMap<string, Category>): CategoryLine[] {
  const keys = new Set([...current.amount.keys(), ...previous.amount.keys()]);
  return [...keys]
    .map((key) => {
      const amountMinor = current.amount.get(key) ?? 0;
      const previousMinor = previous.amount.get(key) ?? 0;
      return {
        categoryId: key,
        ...categoryName(key, cats),
        amountMinor,
        sharePct: total === 0 ? null : (amountMinor / total) * 100,
        previousMinor,
        change: changeOf(amountMinor, previousMinor),
        count: current.count.get(key) ?? 0,
      };
    })
    .sort((a, b) => b.amountMinor - a.amountMinor || b.previousMinor - a.previousMinor || cmp(a.name, b.name) || cmp(a.categoryId, b.categoryId));
}

function growthLines(
  kind: GrowthLine['kind'],
  current: Sums,
  history: Sums[],
  label: (key: string) => string,
): GrowthLine[] {
  const keys = new Set([...current.amount.keys(), ...history.flatMap((h) => [...h.amount.keys()])]);
  const n = history.length;
  return [...keys]
    .map((key) => {
      const currentMinor = current.amount.get(key) ?? 0;
      const historySum = sumMinor(history.map((h) => h.amount.get(key) ?? 0));
      // Compare current * n with the history sum so the average stays exact.
      const scaledGrowth = currentMinor * n - historySum;
      return {
        line: {
          kind,
          key,
          label: label(key),
          currentMinor,
          averageMinor: Math.round(historySum / n),
          growthMinor: Math.round(scaledGrowth / n),
          change: changeOf(currentMinor, historySum, n),
        },
        scaledGrowth,
      };
    })
    .filter((x) => x.scaledGrowth > 0)
    .sort((a, b) => b.scaledGrowth - a.scaledGrowth || cmp(a.line.label, b.line.label) || cmp(a.line.key, b.line.key))
    .slice(0, BIGGEST_CHANGES)
    .map((x) => x.line);
}

/** Longest custom range shown by day; longer ones are shown by month. */
export const MAX_DAILY_SERIES_DAYS = 62;

function monthsOf(start: string, end: string): string[] {
  const out: string[] = [];
  for (let m = `${start.slice(0, 7)}-01`; m.slice(0, 7) <= end.slice(0, 7); m = addMonths(m, 1)) out.push(m.slice(0, 7));
  return out;
}

function seriesOf(period: ReportPeriod, transactions: readonly Transaction[], cats: ReadonlyMap<string, Category>): SpendingReport['series'] {
  const unit = period.kind === 'year' || (period.kind === 'custom' && rangeDays(period) > MAX_DAILY_SERIES_DAYS) ? 'month' : 'day';
  const keys = unit === 'month' ? monthsOf(period.start, period.end) : datesOf(period);
  const points = new Map<string, SeriesPoint>(keys.map((key) => [key, { key, incomeMinor: 0, expenseMinor: 0 }]));
  for (const tx of transactions) {
    const point = points.get(unit === 'month' ? tx.date.slice(0, 7) : tx.date);
    if (!point) continue;
    const bucket = bucketOf(tx, cats);
    if (bucket === 'income') point.incomeMinor += tx.amountMinor;
    else if (bucket === 'expense') point.expenseMinor += tx.amountMinor;
  }
  return { unit, points: keys.map((k) => points.get(k)!) };
}

/**
 * The "where the money goes" report for the period of `kind` containing
 * `anchor`. Deterministic for a given ledger: every list has a total order.
 */
export function spendingReport(ledger: Ledger, kind: PeriodKind, anchor: string, weekStartsOn: number = SATURDAY): SpendingReport {
  const period = periodOf(kind, anchor, weekStartsOn);
  return reportFor(ledger, period, (steps) => shiftPeriod(period, steps, weekStartsOn), weekStartsOn);
}

/**
 * The same report for any From and To: the previous period, the next one
 * and the "biggest changes" baseline are ranges of the same length, just
 * before (or after) it.
 */
export function spendingReportRange(ledger: Ledger, start: string, end: string, weekStartsOn: number = SATURDAY): SpendingReport {
  const period = customPeriod(start, end);
  return reportFor(ledger, period, (steps) => shiftCustom(period, steps), weekStartsOn);
}

function reportFor(ledger: Ledger, period: ReportPeriod, shift: (steps: number) => ReportPeriod, weekStartsOn: number): SpendingReport {
  const cats = byId(ledger.categories);
  const all = unique(ledger.transactions);
  const previous = shift(-1);
  const next = shift(1);
  const current = transactionsIn(all, period);
  const before = transactionsIn(all, previous);

  const totals = totalsOf(current, ledger.categories);
  const now = sumsOf(current, cats);
  const prev = sumsOf(before, cats);

  const history = Array.from({ length: CHANGE_LOOKBACK }, (_, i) => shift(-(i + 1)));
  const historySums = history.map((p) => sumsOf(transactionsIn(all, p), cats));
  const labelOfPayee = (key: string) => {
    const tx = now.payeeLabels.get(key) ?? historySums.map((h) => h.payeeLabels.get(key)).find(Boolean);
    return tx ? tx.payee.trim() : key;
  };
  const labelOfCategory = (key: string) => {
    const { name, parentName } = categoryName(key, cats);
    return parentName ? `${parentName} / ${name}` : name;
  };
  const expenseOnly = (s: ReturnType<typeof sumsOf>) => s.expense;

  return {
    period,
    previous,
    next,
    weekStartsOn,
    totals,
    previousTotals: totalsOf(before, ledger.categories),
    expenseCategories: categoryLines(now.expense, prev.expense, totals.expenseMinor, cats),
    incomeCategories: categoryLines(now.income, prev.income, totals.incomeMinor, cats),
    topPayees: [...now.payees.amount.entries()]
      .map(([key, amountMinor]) => ({ key, payee: labelOfPayee(key), amountMinor, count: now.payees.count.get(key) ?? 0 }))
      .sort((a, b) => b.amountMinor - a.amountMinor || b.count - a.count || cmp(a.payee, b.payee) || cmp(a.key, b.key))
      .slice(0, TOP_PAYEES)
      .map(({ payee, amountMinor, count }) => ({ payee, amountMinor, count })),
    series: seriesOf(period, current, cats),
    biggestChanges: {
      lookback: CHANGE_LOOKBACK,
      periods: history,
      categories: growthLines('category', expenseOnly(now), historySums.map(expenseOnly), labelOfCategory),
      payees: growthLines('payee', now.payees, historySums.map((h) => h.payees), labelOfPayee),
    },
  };
}

// ---------------------------------------------------------------------------
// Net worth
// ---------------------------------------------------------------------------

export interface NetWorth {
  asOf: string;
  accountsMinor: Minor;
  holdingsMinor: Minor;
  totalMinor: Minor;
  accountCount: number;
  holdingCount: number;
  unconfirmedHoldings: number;
}

export function netWorthOf(
  balances: readonly AccountBalance[],
  holdings: { valueMinor: Minor; count: number; unconfirmedCount: number },
  asOf: string,
): NetWorth {
  const accountsMinor = sumMinor(balances.map((b) => b.balanceMinor));
  return {
    asOf,
    accountsMinor,
    holdingsMinor: holdings.valueMinor,
    totalMinor: sumMinor([accountsMinor, holdings.valueMinor]),
    accountCount: balances.length,
    holdingCount: holdings.count,
    unconfirmedHoldings: holdings.unconfirmedCount,
  };
}
