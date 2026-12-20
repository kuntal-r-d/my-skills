import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { holdingsFromSeed, openFinanceStore, putHoldings, type FinanceStore } from '@stock-buddy/finance';
import { createInvestmentsRouter } from '../packages/dashboard/src/investments.js';
import { createLedgerRouter } from '../packages/dashboard/src/ledger.js';

// Every account, payee, figure and date here is invented.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = join(repoRoot, 'packages/dashboard/public');
const TODAY = '2026-03-18'; // a Wednesday; its Saturday week is 14 to 20 March

const quiet = { warn: () => {} };
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), `ibud-ledger-dash-${Math.random().toString(36).slice(2)}-`));
  dirs.push(dir);
  return dir;
}

function folderStore(home: string): FinanceStore {
  return openFinanceStore({ home, defaults: { backend: 'folder' }, logger: quiet }).store;
}

async function withServer<T>(store: FinanceStore, fn: (call: Caller) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use(createInvestmentsRouter({ store, publicDir, today: () => TODAY }));
  app.use(createLedgerRouter({ store, publicDir, today: () => TODAY }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  const call: Caller = async (method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, body: type.includes('json') ? await res.json() : await res.text() };
  };
  try {
    return await fn(call);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Caller = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;

async function seedLedger(call: Caller) {
  const bank = (await call('POST', '/api/ledger/accounts', { name: 'Demo Savings', institution: 'Demo Bank', kind: 'bank', last4: '0007', openingBalance: '10,000', openingDate: '2026-01-01' })).body.id;
  const wallet = (await call('POST', '/api/ledger/accounts', { name: 'Demo Wallet', kind: 'wallet', openingDate: '2026-01-01' })).body.id;
  const add = (body: Record<string, unknown>) => call('POST', '/api/ledger/transactions', body);
  await add({ type: 'income', date: '2026-03-01', accountId: bank, amount: '50,000', categoryId: 'cat-income-salary', payee: 'Demo Employer' });
  await add({ type: 'expense', date: '2026-03-14', accountId: bank, amount: '1,200.50', categoryId: 'cat-expense-food-and-groceries', payee: 'Corner Grocer' });
  await add({ type: 'expense', date: '2026-03-18', time: '12:30', accountId: wallet, amount: '300', categoryId: 'cat-expense-eating-out', payee: 'Cafe Nine', tags: 'lunch' });
  await add({ type: 'expense', date: '2026-02-10', accountId: bank, amount: '800', categoryId: 'cat-expense-food-and-groceries', payee: 'Corner Grocer' });
  await add({ type: 'transfer', date: '2026-03-15', fromAccountId: bank, toAccountId: wallet, amount: '2,000' });
  await add({ type: 'transfer', date: '2026-03-16', fromAccountId: bank, amount: '500', note: 'to an untracked wallet' });
  return { bank, wallet };
}

describe('ledger pages', () => {
  it('serves the three pages with the Investment Buddy nav', async () => {
    await withServer(folderStore(tempHome()), async (call) => {
      for (const page of ['transactions', 'accounts', 'spending']) {
        const res = await call('GET', `/${page}`);
        expect(res.status).toBe(200);
        expect(res.body).toContain('Investment Buddy');
        expect(res.body).toContain(`href="/${page}" aria-current="page"`);
        expect(res.body).toContain('/ledger-common.js');
      }
      const inv = readFileSync(join(publicDir, 'investments.html'), 'utf8');
      for (const page of ['transactions', 'accounts', 'spending']) expect(inv).toContain(`href="/${page}"`);
    });
  });

  it('works with an empty store (AC-3.6)', async () => {
    await withServer(folderStore(tempHome()), async (call) => {
      const meta = await call('GET', '/api/ledger');
      expect(meta.status).toBe(200);
      expect(meta.body).toMatchObject({ accounts: [], transactionCount: 0, categoriesSaved: false, weekStartsOn: 6, today: TODAY });
      expect(meta.body.categories.length).toBeGreaterThan(20);
      const list = await call('GET', '/api/ledger/transactions');
      expect(list.status).toBe(200);
      expect(list.body.transactions).toEqual([]);
      expect(list.body.period).toEqual({ kind: 'month', start: '2026-03-01', end: '2026-03-31' });
      for (const period of ['day', 'week', 'month', 'year']) {
        const sp = await call('GET', `/api/spending?period=${period}`);
        expect(sp.status).toBe(200);
        expect(sp.body.empty).toBe(true);
        expect(sp.body.totals.savingsRatePct).toBeNull();
        expect(sp.body.expenseCategories).toEqual([]);
      }
      const inv = await call('GET', '/api/investments');
      expect(inv.body.netWorth).toMatchObject({ accountCount: 0, holdingCount: 0, total: { minor: 0 } });
    });
  });
});

describe('ledger API', () => {
  it('adds accounts and transactions and reports balances, periods and spending', async () => {
    await withServer(folderStore(tempHome()), async (call) => {
      const { bank, wallet } = await seedLedger(call);

      const meta = (await call('GET', '/api/ledger')).body;
      expect(meta.categoriesSaved).toBe(true);
      const balance = (id: string) => meta.accounts.find((a: { id: string }) => a.id === id).balance.minor;
      // 10,000 + 50,000 - 1,200.50 - 800 - 2,000 - 500
      expect(balance(bank)).toBe(5_549_950);
      // 0 + 2,000 - 300
      expect(balance(wallet)).toBe(170_000);
      expect(meta.accounts.find((a: { id: string }) => a.id === bank).last4).toBe('0007');

      const week = (await call('GET', '/api/ledger/transactions?period=week')).body;
      expect(week.period).toEqual({ kind: 'week', start: '2026-03-14', end: '2026-03-20' });
      // Grocer 14th, transfer legs 15th (two) and 16th (one), cafe 18th: five rows, two expenses.
      expect(week.transactions).toHaveLength(5);
      expect(week.totals.expenses.minor).toBe(150_050);
      expect(week.totals.income.minor).toBe(0);
      expect(week.totals.transfersOut.minor).toBe(250_000);
      expect(week.transactions[0]).toMatchObject({ date: '2026-03-18', payee: 'Cafe Nine', kind: 'expense', tags: ['lunch'] });
      const legs = week.transactions.filter((t: { transferId: string | null }) => t.transferId);
      expect(legs.map((t: { kind: string }) => t.kind).sort()).toEqual(['transfer in', 'transfer out', 'transfer out']);

      const filtered = (await call('GET', `/api/ledger/transactions?period=all&account=${wallet}&q=cafe`)).body;
      expect(filtered.transactions.map((t: { payee: string }) => t.payee)).toEqual(['Cafe Nine']);
      const bySource = (await call('GET', '/api/ledger/transactions?period=all&source=alert')).body;
      expect(bySource.transactions).toEqual([]);

      const month = (await call('GET', '/api/spending?period=month&date=2026-03-05')).body;
      expect(month.totals.income.minor).toBe(5_000_000);
      expect(month.totals.expenses.minor).toBe(150_050);
      expect(month.totals.net.minor).toBe(4_849_950);
      expect(month.totals.savingsRatePct).toBe(97);
      expect(month.expenseCategories.map((c: { name: string; change: unknown }) => [c.name, c.change])).toEqual([
        ['Food and groceries', { kind: 'pct', pct: 50.1 }],
        ['Eating out', { kind: 'new' }],
      ]);
      expect(month.topPayees.map((p: { payee: string }) => p.payee)).toEqual(['Corner Grocer', 'Cafe Nine']);
      expect(month.previous).toEqual({ kind: 'month', start: '2026-02-01', end: '2026-02-28' });
      expect(month.series.points).toHaveLength(31);

      const feb = (await call('GET', '/api/spending?period=month&date=2026-02-01')).body;
      expect(feb.totals.savingsRatePct).toBeNull();

      const inv = (await call('GET', '/api/investments')).body;
      expect(inv.netWorth).toMatchObject({ asOf: TODAY, accountCount: 2, accounts: { minor: 5_719_950 }, total: { minor: 5_719_950 } });
    });
  });

  it('adds holdings value to net worth and flags unconfirmed holdings', async () => {
    const store = folderStore(tempHome());
    await putHoldings(
      store,
      holdingsFromSeed({
        holdings: [
          { id: 'demo-lump', fund: 'Demo Income Fund', manager: 'Demo AMC', kind: 'lump-sum', purchases: [{ date: '2026-01-14', amountBdt: 5000, priceBdt: null, units: null, status: 'unconfirmed' }] },
        ],
      }),
    );
    await withServer(store, async (call) => {
      await call('POST', '/api/ledger/accounts', { name: 'Cash', kind: 'cash', openingBalance: '100', openingDate: '2026-01-01' });
      const inv = (await call('GET', '/api/investments')).body;
      expect(inv.netWorth).toMatchObject({ holdings: { minor: 500_000 }, accounts: { minor: 10_000 }, total: { minor: 510_000 }, unconfirmedHoldings: 1 });
    });
  });

  it('keeps edits and deletes as store events that survive a cache rebuild (AC-3.2)', async () => {
    const home = tempHome();
    const store = folderStore(home);
    let snapshot: unknown;
    await withServer(store, async (call) => {
      const { bank } = await seedLedger(call);
      const all = (await call('GET', '/api/ledger/transactions?period=all')).body.transactions;
      const grocer = all.find((t: { date: string }) => t.date === '2026-03-14');
      const cafe = all.find((t: { payee: string }) => t.payee === 'Cafe Nine');
      const leg = all.find((t: { date: string; transferId: string | null }) => t.date === '2026-03-15');

      const edit = await call('PUT', `/api/ledger/transactions/${grocer.id}`, { date: '2026-03-14', accountId: bank, amount: '999.99', direction: 'out', categoryId: 'cat-expense-food-and-groceries', payee: 'Corner Grocer' });
      expect(edit.status).toBe(200);
      expect((await call('DELETE', `/api/ledger/transactions/${cafe.id}`)).body).toMatchObject({ deleted: 1 });
      expect((await call('DELETE', `/api/ledger/transactions/${leg.id}`)).body).toMatchObject({ deleted: 2 });
      const re = await call('POST', '/api/ledger/transactions/recategorise', { ids: [grocer.id], categoryId: 'cat-expense-shopping' });
      expect(re.body).toMatchObject({ changed: 1 });
      snapshot = (await call('GET', '/api/ledger/transactions?period=all')).body;
    });
    store.clearCache();
    await withServer(folderStore(home), async (call) => {
      const after = (await call('GET', '/api/ledger/transactions?period=all')).body;
      expect(after).toEqual(snapshot);
      const grocer = after.transactions.find((t: { date: string }) => t.date === '2026-03-14');
      expect(grocer).toMatchObject({ amount: { minor: 99_999 }, categoryName: 'Shopping' });
      expect(after.transactions.some((t: { payee: string }) => t.payee === 'Cafe Nine')).toBe(false);
      expect(after.transactions.filter((t: { transferId: string | null }) => t.transferId)).toHaveLength(1);
    });
  });

  it('answers bad requests with 400, unknown ids with 404 and guarded deletes with 409', async () => {
    await withServer(folderStore(tempHome()), async (call) => {
      const { bank } = await seedLedger(call);
      expect((await call('POST', '/api/ledger/transactions', { type: 'expense', date: '2026-03-01', accountId: bank, amount: '0' })).status).toBe(400);
      expect((await call('POST', '/api/ledger/transactions', { type: 'expense', date: '2026-03-01', accountId: bank, amount: '5', categoryId: 'cat-income-salary' })).status).toBe(400);
      expect((await call('POST', '/api/ledger/transactions', { type: 'gift', date: '2026-03-01', accountId: bank, amount: '5' })).status).toBe(400);
      expect((await call('POST', '/api/ledger/accounts', { name: 'X', kind: 'card', last4: '123456', openingDate: '2026-01-01' })).status).toBe(400);
      expect((await call('GET', '/api/spending?period=fortnight')).status).toBe(400);
      expect((await call('GET', '/api/ledger/transactions?date=2026-13-01')).status).toBe(400);
      expect((await call('PUT', '/api/ledger/transactions/tx-nope', { date: '2026-03-01', accountId: bank, amount: '5', direction: 'out' })).status).toBe(404);
      expect((await call('DELETE', `/api/ledger/accounts/${bank}`)).status).toBe(409);
      expect((await call('DELETE', '/api/ledger/categories/cat-expense-food-and-groceries')).status).toBe(409);
      expect((await call('DELETE', '/api/ledger/categories/cat-expense-tax')).status).toBe(200);
      const created = await call('POST', '/api/ledger/categories', { name: 'Pets', kind: 'expense' });
      expect(created.status).toBe(201);
      expect((await call('PUT', `/api/ledger/categories/${created.body.id}`, { name: 'Pet care', kind: 'expense' })).status).toBe(200);
      const names = (await call('GET', '/api/ledger')).body.categories.map((c: { name: string }) => c.name);
      expect(names).toContain('Pet care');
      expect(names).not.toContain('Tax');
    });
  });

  it('honours a configured week start', async () => {
    const store = folderStore(tempHome());
    const app = express();
    app.use(express.json());
    app.use(createLedgerRouter({ store, publicDir, today: () => TODAY, weekStartsOn: 1 }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    try {
      const { port } = server.address() as AddressInfo;
      const res = await (await fetch(`http://127.0.0.1:${port}/api/spending?period=week`)).json();
      expect(res.period).toEqual({ kind: 'week', start: '2026-03-16', end: '2026-03-22' });
      expect(res.weekStartsOn).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
