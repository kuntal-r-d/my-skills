import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FolderBackend } from '../store/backend.js';
import { stateSnapshot } from '../store/events.js';
import { FinanceStore } from '../store/store.js';
import { addDays } from '../holdings.js';
import {
  DEFAULT_CATEGORIES,
  LedgerInputError,
  TRANSFER_CATEGORY_ID,
  buildAccount,
  buildCategory,
  buildTransaction,
  buildTransfer,
  type Account,
  type Category,
  type Transaction,
} from './model.js';
import { dayOfWeek, datesOf, periodOf, shiftPeriod, type PeriodKind } from './periods.js';
import { accountBalances, changeOf, spendingReport, totalsOf, type Ledger } from './reports.js';
import {
  addAccount,
  addCategory,
  addTransaction,
  deleteAccount,
  deleteCategory,
  deleteTransaction,
  readLedger,
  recategorise,
  updateCategory,
  updateTransaction,
} from './ledger-store.js';

// Every name, figure and date in this file is invented.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `ibud-ledger-${tag}-${Math.random().toString(36).slice(2)}-`));
  dirs.push(dir);
  return dir;
}

const quiet = { warn: () => {} };

function folderStore(root: string, cache: string, deviceId = 'dev-aaaaaaaaaaaa'): FinanceStore {
  return new FinanceStore({ backend: new FolderBackend(root, deviceId), deviceId, cacheDir: cache, logger: quiet });
}

const cat = (id: string) => DEFAULT_CATEGORIES.find((c) => c.id === id)!;

function account(id: string, extra: Partial<Account> = {}): Account {
  return { id, name: `Acct ${id}`, institution: 'Demo Bank', kind: 'bank', last4: null, openingBalanceMinor: 0, openingDate: '2025-01-01', currency: 'BDT', ...extra };
}

function tx(id: string, date: string, amountMinor: number, direction: 'in' | 'out', extra: Partial<Transaction> = {}): Transaction {
  return {
    id,
    date,
    time: null,
    accountId: 'a1',
    amountMinor,
    direction,
    categoryId: direction === 'in' ? 'cat-income-salary' : 'cat-expense-food-and-groceries',
    payee: '',
    note: '',
    channel: null,
    transferId: null,
    source: 'manual',
    sourceRef: null,
    tags: [],
    ...extra,
  };
}

/** A deterministic pseudo-random generator (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const EXPENSE_CATS = DEFAULT_CATEGORIES.filter((c) => c.kind === 'expense').map((c) => c.id);
const PAYEES = ['Corner Grocer', 'Metro Rides', 'Power Co', 'Cafe Nine', 'Pharma Plus', 'Book Nook'];

/** A synthetic year: salary monthly, daily-ish spending, transfers between two accounts. */
function syntheticYear(seed = 7): Ledger {
  const r = rng(seed);
  const accounts = [account('a1', { openingBalanceMinor: 500_000_00 }), account('a2', { kind: 'wallet', openingBalanceMinor: 0 })];
  const transactions: Transaction[] = [];
  let n = 0;
  for (const date of datesOf({ start: '2025-01-01', end: '2025-12-31' })) {
    if (date.endsWith('-01')) transactions.push(tx(`t${n++}`, date, 120_000_00, 'in', { payee: 'Demo Employer' }));
    const count = Math.floor(r() * 3);
    for (let i = 0; i < count; i++) {
      transactions.push(
        tx(`t${n++}`, date, 1 + Math.floor(r() * 500_000), 'out', {
          categoryId: EXPENSE_CATS[Math.floor(r() * EXPENSE_CATS.length)],
          payee: PAYEES[Math.floor(r() * PAYEES.length)],
        }),
      );
    }
    if (r() < 0.05) {
      const transferId = `trf${n}`;
      transactions.push(tx(`t${n++}`, date, 5_000_00, 'out', { transferId, categoryId: TRANSFER_CATEGORY_ID }));
      transactions.push(tx(`t${n++}`, date, 5_000_00, 'in', { transferId, categoryId: TRANSFER_CATEGORY_ID, accountId: 'a2' }));
    }
  }
  return { accounts, categories: DEFAULT_CATEGORIES.map((c) => ({ ...c })), transactions };
}

describe('periods', () => {
  it('starts a week on Saturday by default and on the configured day otherwise', () => {
    // 2026-12-20 is a Sunday.
    expect(periodOf('week', '2026-12-20')).toEqual({ kind: 'week', start: '2026-12-19', end: '2026-12-25' });
    expect(periodOf('week', '2026-12-19')).toEqual({ kind: 'week', start: '2026-12-19', end: '2026-12-25' });
    expect(periodOf('week', '2026-12-18')).toEqual({ kind: 'week', start: '2026-12-12', end: '2026-12-18' });
    expect(periodOf('week', '2026-12-20', 1)).toEqual({ kind: 'week', start: '2026-12-14', end: '2026-12-20' });
    expect(dayOfWeek(periodOf('week', '2025-03-04').start)).toBe(6);
  });

  it('gives months, years and their neighbours', () => {
    expect(periodOf('month', '2024-02-17')).toEqual({ kind: 'month', start: '2024-02-01', end: '2024-02-29' });
    expect(periodOf('year', '2024-02-17')).toEqual({ kind: 'year', start: '2024-01-01', end: '2024-12-31' });
    expect(shiftPeriod(periodOf('month', '2025-03-31'), -1)).toEqual({ kind: 'month', start: '2025-02-01', end: '2025-02-28' });
    expect(shiftPeriod(periodOf('day', '2025-01-01'), -1).start).toBe('2024-12-31');
    expect(shiftPeriod(periodOf('week', '2025-01-01'), 1).start).toBe(addDays(periodOf('week', '2025-01-01').start, 7));
    expect(shiftPeriod(periodOf('year', '2025-06-01'), -3).start).toBe('2022-01-01');
  });
});

describe('model', () => {
  const refs = { accounts: [account('a1'), account('a2')], categories: DEFAULT_CATEGORIES.map((c) => ({ ...c })) };

  it('builds an expense from a form, amounts in minor units', () => {
    const t = buildTransaction(
      { date: '2025-05-02', time: '09:30', accountId: 'a1', amount: '1,23,456.78', direction: 'out', categoryId: 'cat-expense-transport', payee: '  Metro   Rides ', tags: 'Work, work,commute' },
      refs,
    );
    expect(t.amountMinor).toBe(12_345_678);
    expect(t.payee).toBe('Metro Rides');
    expect(t.tags).toEqual(['work', 'commute']);
    expect(t.source).toBe('manual');
    expect(t.transferId).toBeNull();
  });

  it('refuses bad input', () => {
    const base = { date: '2025-05-02', accountId: 'a1', amount: '10', direction: 'out' };
    expect(() => buildTransaction({ ...base, amount: '0' }, refs)).toThrow(LedgerInputError);
    expect(() => buildTransaction({ ...base, amount: '-5' }, refs)).toThrow(LedgerInputError);
    expect(() => buildTransaction({ ...base, date: '2025-02-30' }, refs)).toThrow(/date/);
    expect(() => buildTransaction({ ...base, accountId: 'nope' }, refs)).toThrow(/account/);
    expect(() => buildTransaction({ ...base, categoryId: 'cat-income-salary' }, refs)).toThrow(/income category/);
    expect(() => buildTransaction({ ...base, time: '25:00' }, refs)).toThrow(/time/);
    expect(() => buildAccount({ name: 'X', kind: 'card', last4: '12345', openingDate: '2025-01-01' })).toThrow(/four digits/);
    expect(buildAccount({ name: 'Card', kind: 'card', last4: '0042', openingBalance: '-1,500.25', openingDate: '2025-01-01' }).openingBalanceMinor).toBe(-150_025);
  });

  it('builds a two-legged transfer and a one-legged one', () => {
    const two = buildTransfer({ date: '2025-05-02', fromAccountId: 'a1', toAccountId: 'a2', amount: '500' }, refs);
    expect(two.map((t) => [t.accountId, t.direction])).toEqual([['a1', 'out'], ['a2', 'in']]);
    expect(two[0].transferId).toBe(two[1].transferId);
    expect(two[0].categoryId).toBe(TRANSFER_CATEGORY_ID);
    const one = buildTransfer({ date: '2025-05-02', fromAccountId: 'a1', amount: '500' }, refs);
    expect(one).toHaveLength(1);
    expect(() => buildTransfer({ date: '2025-05-02', fromAccountId: 'a1', toAccountId: 'a1', amount: '5' }, refs)).toThrow(/two different/);
  });

  it('refuses a category cycle and a parent of another kind', () => {
    const cats: Category[] = [{ id: 'p', name: 'Home', kind: 'expense', parentId: null }, { id: 'c', name: 'Rent', kind: 'expense', parentId: 'p' }];
    expect(() => buildCategory({ name: 'Home', kind: 'expense', parentId: 'c' }, cats, 'p')).toThrow(/own parent/);
    expect(() => buildCategory({ name: 'Pay', kind: 'income', parentId: 'p' }, cats)).toThrow(/same kind/);
    expect(() => buildCategory({ name: 'rent', kind: 'expense', parentId: 'p' }, cats)).toThrow(/already/);
  });
});

describe('totals (AC-3.1, AC-3.4)', () => {
  const ledger = syntheticYear();
  const independent = (kind: PeriodKind, anchor: string) => {
    const p = periodOf(kind, anchor);
    let income = 0;
    let expense = 0;
    for (const t of ledger.transactions) {
      if (t.date < p.start || t.date > p.end || t.transferId) continue;
      if (t.direction === 'in') income += t.amountMinor;
      else expense += t.amountMinor;
    }
    return { income, expense };
  };

  it('equals the sum of the period transactions for every kind, transfers excluded', () => {
    for (const anchor of ['2025-01-01', '2025-03-15', '2025-06-30', '2025-11-08', '2025-12-31']) {
      for (const kind of ['day', 'week', 'month', 'year'] as const) {
        const report = spendingReport(ledger, kind, anchor);
        const want = independent(kind, anchor);
        expect(report.totals.incomeMinor, `${kind} ${anchor}`).toBe(want.income);
        expect(report.totals.expenseMinor, `${kind} ${anchor}`).toBe(want.expense);
        expect(report.totals.netMinor).toBe(want.income - want.expense);
      }
    }
  });

  it('counts each transaction once: days and months add up to the year', () => {
    const year = spendingReport(ledger, 'year', '2025-07-01').totals;
    const days = datesOf({ start: '2025-01-01', end: '2025-12-31' }).map((d) => spendingReport(ledger, 'day', d).totals);
    const months = Array.from({ length: 12 }, (_, i) => spendingReport(ledger, 'month', `2025-${String(i + 1).padStart(2, '0')}-01`).totals);
    for (const parts of [days, months]) {
      expect(parts.reduce((s, t) => s + t.expenseMinor, 0)).toBe(year.expenseMinor);
      expect(parts.reduce((s, t) => s + t.incomeMinor, 0)).toBe(year.incomeMinor);
      expect(parts.reduce((s, t) => s + t.count, 0)).toBe(year.count);
    }
    // A transaction listed twice is still counted once.
    const doubled = totalsOf([...ledger.transactions, ...ledger.transactions], ledger.categories);
    expect(doubled.expenseMinor).toBe(totalsOf(ledger.transactions, ledger.categories).expenseMinor);
  });

  it('keeps transfers, including one-legged ones and transfer categories, out of income and expense', () => {
    const cats = DEFAULT_CATEGORIES.map((c) => ({ ...c }));
    const t = totalsOf(
      [
        tx('x1', '2025-01-02', 1000, 'out', { transferId: 'trf-1', categoryId: TRANSFER_CATEGORY_ID }),
        tx('x2', '2025-01-02', 700, 'out', { categoryId: TRANSFER_CATEGORY_ID }),
        tx('x3', '2025-01-02', 300, 'out'),
      ],
      cats,
    );
    expect(t).toMatchObject({ expenseMinor: 300, incomeMinor: 0, transferOutMinor: 1700, savingsRatePct: null });
  });

  it('gives a null savings rate with no income and "new" against an empty previous period', () => {
    expect(totalsOf([tx('e', '2025-01-02', 500, 'out')], DEFAULT_CATEGORIES).savingsRatePct).toBeNull();
    expect(totalsOf([tx('i', '2025-01-02', 1000, 'in'), tx('e', '2025-01-02', 250, 'out')], DEFAULT_CATEGORIES).savingsRatePct).toBe(75);
    expect(changeOf(500, 0)).toEqual({ kind: 'new' });
    expect(changeOf(0, 0)).toEqual({ kind: 'none' });
    expect(changeOf(150, 100)).toEqual({ kind: 'pct', pct: 50 });
    const report = spendingReport(
      { accounts: [account('a1')], categories: DEFAULT_CATEGORIES.map((c) => ({ ...c })), transactions: [tx('e', '2025-02-10', 500, 'out')] },
      'month',
      '2025-02-10',
    );
    expect(report.expenseCategories[0]).toMatchObject({ categoryId: 'cat-expense-food-and-groceries', change: { kind: 'new' }, sharePct: 100 });
    expect(report.totals.savingsRatePct).toBeNull();
  });
});

describe('balances (AC-3.3)', () => {
  it('equals the opening balance plus signed transactions, in integer minor units', () => {
    const ledger = syntheticYear();
    const balances = accountBalances(ledger, '2025-12-31');
    for (const b of balances) {
      const signed = ledger.transactions
        .filter((t) => t.accountId === b.account.id)
        .reduce((s, t) => s + (t.direction === 'in' ? t.amountMinor : -t.amountMinor), 0);
      expect(b.balanceMinor).toBe(b.account.openingBalanceMinor + signed);
      expect(Number.isSafeInteger(b.balanceMinor)).toBe(true);
    }
  });

  it('leaves out transactions before the opening date and after the as-of date', () => {
    const ledger: Ledger = {
      accounts: [account('a1', { openingBalanceMinor: 10_00, openingDate: '2025-03-01' })],
      categories: DEFAULT_CATEGORIES.map((c) => ({ ...c })),
      transactions: [tx('old', '2025-02-28', 99_00, 'out'), tx('in', '2025-03-01', 5_10, 'in'), tx('later', '2025-04-02', 1_00, 'out')],
    };
    const [b] = accountBalances(ledger, '2025-03-31');
    expect(b).toMatchObject({ balanceMinor: 15_10, beforeOpening: 1, afterAsOf: 1, transactionCount: 1 });
    // 0.10 + 0.20 style values stay exact.
    const exact = accountBalances(
      { ...ledger, transactions: [tx('p', '2025-03-02', 10, 'in'), tx('q', '2025-03-02', 20, 'in')] },
      '2025-03-31',
    )[0];
    expect(exact.balanceMinor).toBe(10_30);
  });
});

describe('spending report and biggest changes (AC-3.5)', () => {
  it('is deterministic for a synthetic year, whatever the input order', () => {
    const ledger = syntheticYear(11);
    const shuffled = { ...ledger, transactions: [...ledger.transactions].reverse() };
    for (const kind of ['week', 'month', 'year'] as const) {
      const a = spendingReport(ledger, kind, '2025-10-15');
      const b = spendingReport(shuffled, kind, '2025-10-15');
      expect(b).toEqual(a);
    }
  });

  it('lists what grew most against the average of the previous three periods', () => {
    const ledger: Ledger = {
      accounts: [account('a1')],
      categories: DEFAULT_CATEGORIES.map((c) => ({ ...c })),
      transactions: [
        // Transport: 100 in each of Jan to Mar, 400 in Apr: +300.
        ...['01', '02', '03'].map((m) => tx(`tr${m}`, `2025-${m}-05`, 100_00, 'out', { categoryId: 'cat-expense-transport', payee: 'Metro Rides' })),
        tx('tr04', '2025-04-05', 400_00, 'out', { categoryId: 'cat-expense-transport', payee: 'metro  rides' }),
        // Eating out: nothing before, 50 in Apr: new.
        tx('eo04', '2025-04-09', 50_00, 'out', { categoryId: 'cat-expense-eating-out', payee: 'Cafe Nine' }),
        // Health: 300 per month before, 100 in Apr: shrank, not listed.
        ...['01', '02', '03'].map((m) => tx(`h${m}`, `2025-${m}-07`, 300_00, 'out', { categoryId: 'cat-expense-health', payee: 'Pharma Plus' })),
        tx('h04', '2025-04-07', 100_00, 'out', { categoryId: 'cat-expense-health', payee: 'Pharma Plus' }),
        // A transfer never counts.
        tx('t04', '2025-04-10', 9_000_00, 'out', { transferId: 'trf', categoryId: TRANSFER_CATEGORY_ID, payee: 'Own wallet' }),
      ],
    };
    const report = spendingReport(ledger, 'month', '2025-04-20');
    expect(report.biggestChanges.periods.map((p) => p.start)).toEqual(['2025-03-01', '2025-02-01', '2025-01-01']);
    expect(report.biggestChanges.categories.map((c) => [c.label, c.growthMinor, c.averageMinor, c.change])).toEqual([
      ['Transport', 300_00, 100_00, { kind: 'pct', pct: 300 }],
      ['Eating out', 50_00, 0, { kind: 'new' }],
    ]);
    expect(report.biggestChanges.payees.map((p) => p.label)).toEqual(['metro  rides', 'Cafe Nine']);
    expect(report.topPayees.map((p) => [p.payee, p.amountMinor])).toEqual([
      ['metro  rides', 400_00],
      ['Pharma Plus', 100_00],
      ['Cafe Nine', 50_00],
    ]);
    expect(report.totals.expenseMinor).toBe(550_00);
    expect(report.series.unit).toBe('day');
    expect(report.series.points).toHaveLength(30);
    expect(report.series.points.reduce((s, p) => s + p.expenseMinor, 0)).toBe(550_00);
    expect(spendingReport(ledger, 'year', '2025-04-20').series.points.map((p) => p.key)).toHaveLength(12);
  });

  it('works on an empty ledger', () => {
    const report = spendingReport({ accounts: [], categories: [], transactions: [] }, 'week', '2025-04-20');
    expect(report.totals).toMatchObject({ incomeMinor: 0, expenseMinor: 0, savingsRatePct: null, count: 0 });
    expect(report.expenseCategories).toEqual([]);
    expect(report.topPayees).toEqual([]);
    expect(report.biggestChanges.categories).toEqual([]);
  });
});

describe('ledger on the store (AC-3.2)', () => {
  it('writes defaults on the first write, and edits and deletes survive a cache rebuild', async () => {
    const root = tempDir('root');
    const cache = tempDir('cache');
    const store = folderStore(root, cache);

    const empty = await readLedger(store);
    expect(empty.categoriesSaved).toBe(false);
    expect(empty.ledger.categories).toHaveLength(DEFAULT_CATEGORIES.length);
    expect(empty.ledger.transactions).toEqual([]);

    const bank = await addAccount(store, { name: 'Demo Savings', institution: 'Demo Bank', kind: 'bank', last4: '0001', openingBalance: '1000', openingDate: '2025-01-01' });
    const wallet = await addAccount(store, { name: 'Demo Wallet', kind: 'wallet', openingDate: '2025-01-01' });
    const [lunch] = await addTransaction(store, { type: 'expense', date: '2025-01-03', accountId: bank.id, amount: '250', categoryId: 'cat-expense-eating-out', payee: 'Cafe Nine' });
    const [, other] = await addTransaction(store, { type: 'transfer', date: '2025-01-04', fromAccountId: bank.id, toAccountId: wallet.id, amount: '300' });
    const [pay] = await addTransaction(store, { type: 'income', date: '2025-01-05', accountId: bank.id, amount: '5000', categoryId: 'cat-income-salary' });

    await updateTransaction(store, lunch.id, { date: '2025-01-03', accountId: bank.id, amount: '275.50', direction: 'out', categoryId: 'cat-expense-eating-out', payee: 'Cafe Nine' });
    await updateTransaction(store, other.id, { date: '2025-01-06', accountId: wallet.id, amount: '350', categoryId: TRANSFER_CATEGORY_ID });
    expect(await deleteTransaction(store, pay.id)).toBe(1);

    const before = await readLedger(store);
    expect(before.categoriesSaved).toBe(true);
    const legs = before.ledger.transactions.filter((t) => t.transferId);
    expect(legs.map((t) => [t.date, t.amountMinor])).toEqual([
      ['2025-01-06', 350_00],
      ['2025-01-06', 350_00],
    ]);
    expect(before.ledger.transactions.find((t) => t.id === lunch.id)?.amountMinor).toBe(275_50);
    expect(before.ledger.transactions.some((t) => t.id === pay.id)).toBe(false);
    const balances = accountBalances(before.ledger, '2025-12-31');
    expect(balances.map((b) => b.balanceMinor)).toEqual(
      before.ledger.accounts.map((a) => (a.id === bank.id ? 1000_00 - 275_50 - 350_00 : 350_00)),
    );

    store.clearCache();
    const rebuilt = await readLedger(folderStore(root, cache));
    expect(stateSnapshot(rebuilt.read.state)).toEqual(stateSnapshot(before.read.state));

    // Deleting a transfer leg removes both legs.
    expect(await deleteTransaction(store, other.id)).toBe(2);
    expect((await readLedger(store)).ledger.transactions.map((t) => t.id)).toEqual([lunch.id]);
  });

  it('recategorises in bulk and guards accounts and categories still in use', async () => {
    const store = folderStore(tempDir('root'), tempDir('cache'));
    const bank = await addAccount(store, { name: 'Demo', kind: 'bank', openingDate: '2025-01-01' });
    const rows = [];
    for (let i = 1; i <= 3; i++) {
      rows.push(...(await addTransaction(store, { type: 'expense', date: `2025-02-0${i}`, accountId: bank.id, amount: '10' })));
    }
    const [income] = await addTransaction(store, { type: 'income', date: '2025-02-04', accountId: bank.id, amount: '10' });
    expect(await recategorise(store, rows.map((r) => r.id), 'cat-expense-transport')).toBe(3);
    expect(await recategorise(store, rows.map((r) => r.id), 'cat-expense-transport')).toBe(0);
    await expect(recategorise(store, [rows[0].id, income.id], 'cat-expense-transport')).rejects.toThrow(/expense category/);

    const own = await addCategory(store, { name: 'Commute', kind: 'expense', parentId: 'cat-expense-transport' });
    await expect(deleteCategory(store, 'cat-expense-transport')).rejects.toThrow(/sub-categories/);
    await recategorise(store, [rows[0].id], own.id);
    await expect(updateCategory(store, own.id, { name: 'Commute', kind: 'income' })).rejects.toThrow(/fits money in only/);
    await expect(updateCategory(store, own.id, { name: 'Commute', kind: 'income', parentId: 'cat-expense-transport' })).rejects.toThrow(/same kind/);
    await expect(deleteCategory(store, own.id)).rejects.toMatchObject({ status: 409 });
    await expect(deleteAccount(store, bank.id)).rejects.toMatchObject({ status: 409 });

    const view = await readLedger(store);
    expect(view.ledger.transactions.filter((t) => t.categoryId === 'cat-expense-transport')).toHaveLength(2);
    expect(cat('cat-expense-transport').name).toBe('Transport');
  });

  it('lets two devices write defaults without duplicating categories', async () => {
    const root = tempDir('root');
    const cacheB = tempDir('cb');
    const a = folderStore(root, tempDir('ca'), 'dev-aaaaaaaaaaaa');
    // Device b is offline, so it cannot see a's defaults and writes its own.
    const bOffline = new FinanceStore({
      backend: new FolderBackend(root, 'dev-bbbbbbbbbbbb'),
      deviceId: 'dev-bbbbbbbbbbbb',
      cacheDir: cacheB,
      logger: quiet,
      offline: true,
    });
    await addAccount(a, { name: 'One', kind: 'cash', openingDate: '2025-01-01' });
    await addAccount(bOffline, { name: 'Two', kind: 'cash', openingDate: '2025-01-01' });
    expect((await readLedger(bOffline)).ledger.accounts).toHaveLength(1);
    // Back online, b uploads its outbox; both devices wrote the same category ids.
    await folderStore(root, cacheB, 'dev-bbbbbbbbbbbb').flushOutbox();
    const view = await readLedger(a);
    expect(view.read.events.filter((e) => e.entity === 'category')).toHaveLength(2 * DEFAULT_CATEGORIES.length);
    expect(view.ledger.categories).toHaveLength(DEFAULT_CATEGORIES.length);
    expect(view.ledger.accounts).toHaveLength(2);
  });
});
