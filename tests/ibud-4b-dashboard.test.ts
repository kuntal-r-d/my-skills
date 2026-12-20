import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { openFinanceStore, readLedger, type ConnectorClient, type FinanceStore, type PeriodFetchReport } from '@stock-buddy/finance';
import { createAlertsRouter } from '../packages/dashboard/src/alerts.js';
import { createInvestmentsRouter } from '../packages/dashboard/src/investments.js';
import { createLedgerRouter } from '../packages/dashboard/src/ledger.js';
import { createRecordsRouter } from '../packages/dashboard/src/records.js';

// Round 4b: periods, filters, and add/edit/delete/undo/restore for every
// money record over HTTP. Every account, payee, figure and message is invented.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = join(repoRoot, 'packages/dashboard/public');
const TODAY = '2026-03-18';
const quiet = { warn: () => {} };
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function folderStore(): { store: FinanceStore; home: string } {
  const home = mkdtempSync(join(tmpdir(), `ibud-4b-dash-${Math.random().toString(36).slice(2)}-`));
  dirs.push(home);
  return { store: openFinanceStore({ home, defaults: { backend: 'folder' }, logger: quiet }).store, home };
}

function reopen(home: string): FinanceStore {
  return openFinanceStore({ home, defaults: { backend: 'folder' }, logger: quiet }).store;
}

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString();
const ymd = (offset: number) => day(offset).slice(0, 10);

const MAIL = [
  { id: 'demo-a', from: 'BRAC Bank Astha <astha@bracbank.com>', subject: 'Transaction completed successfully', date: day(-3), bodyContentType: 'text/plain', body: 'Your BBL A/C: ****4321 has been Debited by Tk 2,000.00 for Fund Transfer.' },
  { id: 'demo-b', from: 'BRAC Bank Astha <astha@bracbank.com>', subject: 'Transaction completed successfully', date: day(-2), bodyContentType: 'text/plain', body: 'Your BBL A/C: ****4321 has been Credited by Tk 700.00.' },
];

function fakeClient(): ConnectorClient {
  return {
    async call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
      if (tool === 'list_accounts') return { accounts: [{ id: 'acct-demo', provider: 'google' }] } as T;
      if (tool === 'search_mail') {
        const from = Date.parse(String(args.dateFrom));
        const to = Date.parse(String(args.dateTo));
        return { results: MAIL.filter((m) => m.from.includes(String(args.sender)) && Date.parse(m.date) >= from && Date.parse(m.date) <= to), nextPageToken: null } as T;
      }
      throw new Error(`unexpected tool ${tool}`);
    },
  } as ConnectorClient;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Caller = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;

async function withServer<T>(store: FinanceStore, fn: (call: Caller) => Promise<T>, alertsExtra: Record<string, unknown> = {}): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use(createInvestmentsRouter({ store, publicDir, today: () => TODAY }));
  app.use(createLedgerRouter({ store, publicDir, today: () => TODAY }));
  app.use(createAlertsRouter({ store, client: fakeClient(), publicDir, ...alertsExtra }));
  app.use(createRecordsRouter({ store }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const call: Caller = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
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

async function idle(call: Caller) {
  for (let i = 0; i < 200; i++) {
    const job = await call('GET', '/api/alerts/sync');
    if (!job.body.running) return job.body;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('the Gmail job did not finish');
}

async function seed(call: Caller) {
  const bank = (await call('POST', '/api/ledger/accounts', { name: 'Demo Savings', institution: 'BRAC Bank', kind: 'bank', last4: '4321', openingBalance: '10,000', openingDate: '2026-01-01' })).body.id;
  const wallet = (await call('POST', '/api/ledger/accounts', { name: 'Demo Wallet', kind: 'wallet', openingDate: '2026-01-01' })).body.id;
  const add = async (b: Record<string, unknown>) => (await call('POST', '/api/ledger/transactions', b)).body.ids as string[];
  const [grocer] = await add({ type: 'expense', date: '2026-03-02', accountId: bank, amount: '1,200', categoryId: 'cat-expense-food-and-groceries', payee: 'Corner Grocer' });
  const [cafe] = await add({ type: 'expense', date: '2026-03-10', accountId: wallet, amount: '300', categoryId: 'cat-expense-eating-out', payee: 'Cafe Nine' });
  const [pay] = await add({ type: 'income', date: '2026-02-25', accountId: bank, amount: '50,000', categoryId: 'cat-income-salary', payee: 'Demo Employer' });
  const legs = await add({ type: 'transfer', date: '2026-03-05', fromAccountId: bank, toAccountId: wallet, amount: '2,000' });
  return { bank, wallet, grocer, cafe, pay, legs };
}

describe('round 4b: records over HTTP', () => {
  it('every write answers with an undo id; undo reverses it and a second undo is refused', async () => {
    const { store } = folderStore();
    await withServer(store, async (call) => {
      const { grocer, bank } = await seed(call);
      const edit = await call('PUT', `/api/ledger/transactions/${grocer}`, { date: '2026-03-02', accountId: bank, amount: '1,200', direction: 'out', categoryId: 'cat-expense-food-and-groceries', payee: 'Demo Market' });
      expect(edit.status).toBe(200);
      expect(typeof edit.body.undo).toBe('string');
      expect((await readLedger(store)).ledger.transactions.find((t) => t.id === grocer)?.payee).toBe('Demo Market');
      const undo = await call('POST', '/api/records/undo', { actionId: edit.body.undo });
      expect(undo.status).toBe(200);
      expect(undo.body.reverted).toBe(1);
      expect((await readLedger(store)).ledger.transactions.find((t) => t.id === grocer)?.payee).toBe('Corner Grocer');
      expect((await call('POST', '/api/records/undo', { actionId: edit.body.undo })).status).toBe(409);
      expect((await call('POST', '/api/records/undo', {})).status).toBe(400);

      const history = await call('GET', `/api/records/transaction/${grocer}/history`);
      expect(history.body.history.map((h: { op: string }) => h.op)).toEqual(['add', 'edit', 'edit']);
      expect(history.body.history[1].changes).toEqual([{ field: 'payee', from: 'Corner Grocer', to: 'Demo Market' }]);
      expect(history.body.history[2].undo).toBe(true);
      expect(history.body.history[0].thisDevice).toBe(true);
    });
  });

  it('deletes, lists and restores a transfer with both legs, identical after a cache rebuild', async () => {
    const { store, home } = folderStore();
    await withServer(store, async (call) => {
      const { legs } = await seed(call);
      const before = (await readLedger(store)).ledger.transactions.filter((t) => legs.includes(t.id));
      expect((await call('DELETE', `/api/ledger/transactions/${legs[0]}`)).body.deleted).toBe(2);
      const deleted = await call('GET', '/api/records/transaction/deleted');
      expect(deleted.body.deleted.map((d: { id: string }) => d.id).sort()).toEqual([...legs].sort());
      const restored = await call('POST', `/api/records/transaction/${legs[1]}/restore`);
      expect(restored.body.restored).toBe(2);
      expect((await call('GET', '/api/records/transaction/deleted')).body.deleted).toHaveLength(0);
      await store.clearCache();
      const after = (await readLedger(reopen(home))).ledger.transactions.filter((t) => legs.includes(t.id));
      expect(after).toEqual(before);
    });
  });

  it('bulk edits and deletes many rows as one undoable action', async () => {
    const { store } = folderStore();
    await withServer(store, async (call) => {
      const { grocer, cafe, pay } = await seed(call);
      const bulk = await call('POST', '/api/ledger/transactions/bulk', { ids: [grocer, cafe], set: { categoryId: 'cat-expense-shopping', date: '2026-03-12' } });
      expect(bulk.status).toBe(200);
      expect(bulk.body.changed).toBe(2);
      let txs = (await readLedger(store)).ledger.transactions;
      expect(txs.filter((t) => t.categoryId === 'cat-expense-shopping' && t.date === '2026-03-12')).toHaveLength(2);
      expect((await call('POST', '/api/records/undo', { actionId: bulk.body.undo })).body.reverted).toBe(2);
      txs = (await readLedger(store)).ledger.transactions;
      expect(txs.find((t) => t.id === cafe)?.categoryId).toBe('cat-expense-eating-out');

      const del = await call('POST', '/api/ledger/transactions/bulk-delete', { ids: [grocer, cafe, pay] });
      expect(del.body.deleted).toBe(3);
      expect((await call('POST', '/api/records/undo', { actionId: del.body.undo })).body.reverted).toBe(3);
      expect((await readLedger(store)).ledger.transactions).toHaveLength(5);
      expect((await call('POST', '/api/ledger/transactions/bulk', { ids: [grocer], set: { kind: 'sideways' } })).status).toBe(400);
    });
  });

  it('filters lists by a custom period, kind, account, category and text', async () => {
    const { store } = folderStore();
    await withServer(store, async (call) => {
      const { wallet } = await seed(call);
      const range = await call('GET', '/api/ledger/transactions?period=custom&from=2026-03-01&to=2026-03-09');
      expect(range.body.transactions.map((t: { payee: string }) => t.payee).sort()).toEqual(['', '', 'Corner Grocer']);
      expect(range.body.previous).toMatchObject({ start: '2026-02-20', end: '2026-02-28' });
      const kind = await call('GET', '/api/ledger/transactions?period=all&kind=income');
      expect(kind.body.transactions).toHaveLength(1);
      const acct = await call('GET', `/api/ledger/transactions?period=all&account=${wallet}&q=cafe`);
      expect(acct.body.transactions.map((t: { payee: string }) => t.payee)).toEqual(['Cafe Nine']);
      const cat = await call('GET', '/api/ledger/transactions?period=all&category=cat-expense-food-and-groceries');
      expect(cat.body.transactions).toHaveLength(1);
      expect((await call('GET', '/api/ledger/transactions?period=custom&from=2026-03-09&to=2026-03-01')).status).toBe(400);

      const spend = await call('GET', '/api/spending?period=custom&from=2026-02-01&to=2026-03-31&kind=expense');
      expect(spend.status).toBe(200);
      expect(spend.body.period).toMatchObject({ start: '2026-02-01', end: '2026-03-31' });
      expect(spend.body.totals.income.minor).toBe(0);
      expect(spend.body.filtered).toBe(true);
    });
  });

  it('never deletes an account with transactions silently: move them, or archive it, or restore', async () => {
    const { store } = folderStore();
    await withServer(store, async (call) => {
      const { bank, wallet, cafe } = await seed(call);
      const refused = await call('DELETE', `/api/ledger/accounts/${wallet}`);
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/move them to another account or archive it/);
      const archived = await call('POST', `/api/ledger/accounts/${wallet}/archive`, { archived: true });
      expect(archived.body.archived).toBe(true);
      expect((await readLedger(store)).ledger.accounts.find((a) => a.id === wallet)?.archived).toBe(true);
      await call('POST', `/api/ledger/accounts/${wallet}/archive`, { archived: false });

      const third = (await call('POST', '/api/ledger/accounts', { name: 'Demo Spare', kind: 'cash', openingDate: '2026-01-01' })).body.id;
      const moved = await call('DELETE', `/api/ledger/accounts/${wallet}?moveTo=${third}`);
      expect(moved.status).toBe(200);
      expect(moved.body.moved).toBeGreaterThan(0);
      expect((await readLedger(store)).ledger.transactions.find((t) => t.id === cafe)?.accountId).toBe(third);
      // Moving onto the other leg's account would make a transfer to itself.
      expect((await call('DELETE', `/api/ledger/accounts/${third}?moveTo=${bank}`)).status).toBe(409);

      expect((await call('POST', '/api/records/undo', { actionId: moved.body.undo })).status).toBe(200);
      const ledger = (await readLedger(store)).ledger;
      expect(ledger.accounts.some((a) => a.id === wallet)).toBe(true);
      expect(ledger.transactions.find((t) => t.id === cafe)?.accountId).toBe(wallet);
    });
  });

  it('adds, edits, deletes and restores categories and rules', async () => {
    const { store } = folderStore();
    await withServer(store, async (call) => {
      const cat = await call('POST', '/api/ledger/categories', { name: 'Demo hobbies', kind: 'expense' });
      expect(cat.status).toBe(201);
      await call('PUT', `/api/ledger/categories/${cat.body.id}`, { name: 'Demo crafts', kind: 'expense' });
      expect((await call('DELETE', `/api/ledger/categories/${cat.body.id}`)).status).toBe(200);
      expect((await call('GET', '/api/records/category/deleted')).body.deleted[0]).toMatchObject({ id: cat.body.id, label: 'Demo crafts' });
      await call('POST', `/api/records/category/${cat.body.id}/restore`);
      expect((await readLedger(store)).ledger.categories.find((c) => c.id === cat.body.id)?.name).toBe('Demo crafts');

      const rule = await call('POST', '/api/alerts/rules', { contains: 'demo mart', field: 'payee', categoryId: 'cat-expense-food-and-groceries' });
      const edited = await call('PUT', `/api/alerts/rules/${rule.body.id}`, { contains: 'demo store', field: 'text', categoryId: 'cat-expense-shopping' });
      expect(edited.body).toMatchObject({ contains: 'demo store', field: 'text', categoryId: 'cat-expense-shopping' });
      await call('DELETE', `/api/alerts/rules/${rule.body.id}`);
      const restored = await call('POST', `/api/records/rule/${rule.body.id}/restore`);
      expect(restored.body.restored).toBe(1);
      expect((await call('GET', '/api/alerts')).body.rules[0]).toMatchObject({ contains: 'demo store' });
      expect((await call('GET', '/api/records/reviewItem/deleted')).status).toBe(404);
    });
  });

  it('adds, edits and deletes holdings, cash flows and valuations with undo and restore', async () => {
    const { store } = folderStore();
    await withServer(store, async (call) => {
      const add = await call('POST', '/api/investments', { name: 'Demo Growth Fund', manager: 'Demo AMC', kind: 'lump-sum', firstDeposit: { date: '2026-01-10', amount: '1,00,000' } });
      expect(add.status).toBe(201);
      const id = add.body.id;
      let h = add.body.holdings.find((x: { id: string }) => x.id === id);
      expect(h).toMatchObject({ status: 'unconfirmed', invested: { minor: 10_000_000 } });

      let res = await call('POST', `/api/investments/${id}/flows`, { date: '2026-02-10', kind: 'deposit', amount: '50,000' });
      h = res.body.holdings.find((x: { id: string }) => x.id === id);
      expect(h.invested.minor).toBe(15_000_000);
      const key = h.cashFlows.find((f: { date: string }) => f.date === '2026-02-10').key;
      res = await call('PUT', `/api/investments/${id}/flows`, { key, date: '2026-02-10', kind: 'deposit', amount: '40,000' });
      expect(res.body.holdings.find((x: { id: string }) => x.id === id).invested.minor).toBe(14_000_000);

      res = await call('POST', `/api/investments/${id}/valuation`, { asOf: '2026-03-15', value: '1,50,000' });
      h = res.body.holdings.find((x: { id: string }) => x.id === id);
      expect(h).toMatchObject({ status: 'confirmed', value: { minor: 15_000_000 }, gain: { minor: 1_000_000 } });
      expect(h.xirrPct).not.toBeNull();

      const key2 = res.body.holdings.find((x: { id: string }) => x.id === id).cashFlows.find((f: { date: string }) => f.date === '2026-02-10').key;
      res = await call('DELETE', `/api/investments/${id}/flows?key=${encodeURIComponent(key2)}`);
      expect(res.status).toBe(200);
      expect(res.body.holdings.find((x: { id: string }) => x.id === id).invested.minor).toBe(10_000_000);
      await call('POST', '/api/records/undo', { actionId: res.body.undo });

      res = await call('PUT', `/api/investments/${id}`, { name: 'Demo Balanced Fund' });
      expect(res.body.holdings.find((x: { id: string }) => x.id === id).name).toBe('Demo Balanced Fund');

      res = await call('DELETE', `/api/investments/${id}`);
      expect(res.body.holdings).toHaveLength(0);
      const gone = await call('GET', '/api/records/holding/deleted');
      expect(gone.body.deleted[0]).toMatchObject({ id, label: 'Demo Balanced Fund' });
      await call('POST', `/api/records/holding/${id}/restore`);
      const back = (await call('GET', '/api/investments')).body.holdings.find((x: { id: string }) => x.id === id);
      expect(back).toMatchObject({ name: 'Demo Balanced Fund', invested: { minor: 14_000_000 } });
      expect((await call('GET', `/api/records/holding/${id}/history`)).body.history.map((x: { op: string }) => x.op)).toContain('restore');

      expect((await call('POST', '/api/investments', { name: '', kind: 'sip' })).status).toBe(400);
      expect((await call('DELETE', `/api/investments/${id}/flows?key=nope`)).status).toBe(409);
    });
  });
});

describe('round 4b: review rows both ways, split, and period fetch over HTTP', () => {
  async function queued(call: Caller) {
    await call('POST', '/api/ledger/accounts', { name: 'Demo savings', institution: 'BRAC Bank', kind: 'bank', last4: '4321', openingBalance: '0', openingDate: '2026-01-01' });
    const started = await call('POST', '/api/alerts/fetch', { from: ymd(-5), to: ymd(0), senders: ['brac-astha'] });
    expect(started.status).toBe(202);
    const job = await idle(call);
    expect(job.last).toMatchObject({ status: 'done', totals: { queued: 2 } });
    const rows = (await call('GET', '/api/alerts')).body.rows as { id: string; direction: string; amount: { minor: number } }[];
    return { debit: rows.find((r) => r.direction === 'out')!, credit: rows.find((r) => r.direction === 'in')! };
  }

  it('plans a period, fetches it without moving the sync cursor, and refetching queues nothing', async () => {
    const { store } = folderStore();
    await withServer(store, async (call) => {
      const plan = await call('POST', '/api/alerts/fetch/plan', { from: '2026-03-01', to: '2026-03-31', senders: ['brac-astha'] });
      expect(plan.body).toMatchObject({ senders: 1, windows: 5, seconds: 15 });
      expect((await call('POST', '/api/alerts/fetch/plan', { from: '2026-03-31', to: '2026-03-01' })).status).toBe(400);
      expect((await call('POST', '/api/alerts/fetch/plan', { from: '2026-03-01', to: '2026-03-31', senders: ['nobody'] })).status).toBe(400);

      await queued(call);
      expect((await call('GET', '/api/alerts')).body.cursors).toEqual([]);
      await call('POST', '/api/alerts/fetch', { from: ymd(-5), to: ymd(0), senders: ['brac-astha'] });
      const again = await idle(call);
      expect(again.last.totals).toMatchObject({ queued: 0, alreadySeen: 2 });
      expect((await call('GET', '/api/alerts')).body.counts.pending).toBe(2);
    });
  });

  it('cancel stops a period fetch between windows and keeps what was read', async () => {
    const { store } = folderStore();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let stopped = false;
    const fetch = async (o: { shouldStop?: () => boolean }): Promise<PeriodFetchReport> => {
      await gate;
      stopped = o.shouldStop?.() === true;
      const totals = { messages: 1, queued: 1, warnings: 0, skippedSecurity: 0, skippedOther: 0, alreadySeen: 0, restored: 0 };
      return { status: stopped ? 'cancelled' : 'done', error: null, startedAt: '', finishedAt: '', seconds: 0, perSender: {}, totals, from: '2026-03-01', to: '2026-03-31', windows: { done: 1, total: 5 } };
    };
    await withServer(
      store,
      async (call) => {
        expect((await call('POST', '/api/alerts/fetch', { from: '2026-03-01', to: '2026-03-31' })).status).toBe(202);
        expect((await call('POST', '/api/alerts/fetch', { from: '2026-03-01', to: '2026-03-31' })).status).toBe(409);
        expect((await call('POST', '/api/alerts/sync', {})).status).toBe(409);
        const cancel = await call('POST', '/api/alerts/cancel');
        expect(cancel.body).toMatchObject({ running: true, kind: 'period', cancelRequested: true });
        release();
        const job = await idle(call);
        expect(stopped).toBe(true);
        expect(job.last).toMatchObject({ status: 'cancelled', windows: { done: 1, total: 5 } });
      },
      { fetch },
    );
  });

  it('sends an accepted row back to review and restores a skipped one, each undoable', async () => {
    const { store } = folderStore();
    await withServer(store, async (call) => {
      const { debit, credit } = await queued(call);
      await call('POST', '/api/alerts/accept', { ids: [debit.id] });
      await call('POST', '/api/alerts/skip', { ids: [credit.id] });
      let data = (await call('GET', '/api/alerts')).body;
      expect(data.accepted.map((i: { id: string }) => i.id)).toEqual([debit.id]);
      expect(data.skipped.map((i: { id: string }) => i.id)).toEqual([credit.id]);
      expect(data.accepted[0].transactionCount).toBe(1);

      const back = await call('POST', '/api/alerts/send-back', { ids: [debit.id] });
      expect(back.body).toMatchObject({ rows: 1, transactions: 1 });
      expect((await readLedger(store)).ledger.transactions).toHaveLength(0);
      const restored = await call('POST', '/api/alerts/restore', { ids: [credit.id] });
      expect(restored.body.restored).toBe(1);
      data = (await call('GET', '/api/alerts')).body;
      expect(data.counts.pending).toBe(2);

      await call('POST', '/api/records/undo', { actionId: back.body.undo });
      expect((await readLedger(store)).ledger.transactions).toHaveLength(1);
      expect((await call('GET', '/api/alerts')).body.counts.pending).toBe(1);
    });
  });

  it('splits an alert into parts that must add up to its amount', async () => {
    const { store } = folderStore();
    await withServer(store, async (call) => {
      const { debit } = await queued(call);
      const short = await call('POST', `/api/alerts/${debit.id}/split`, { parts: [{ amount: '1,990' }, { amount: '0' }] });
      expect(short.status).toBe(400);
      const off = await call('POST', `/api/alerts/${debit.id}/split`, { parts: [{ amount: '1,990' }, { amount: '5' }] });
      expect(off.status).toBe(400);
      expect(off.body.error).toMatch(/Tk 5\.00 still to place/);
      const ok = await call('POST', `/api/alerts/${debit.id}/split`, { parts: [{ amount: '1,990', payee: 'Demo shop' }, { amount: '10', categoryId: 'cat-expense-fees-and-charges' }] });
      expect(ok.status).toBe(200);
      expect(ok.body.transactions).toBe(2);
      const txs = (await readLedger(store)).ledger.transactions;
      expect(txs.reduce((s, t) => s + t.amountMinor, 0)).toBe(debit.amount.minor);
    });
  });

  it('filters the review queue by date, kind and text', async () => {
    const { store } = folderStore();
    await withServer(store, async (call) => {
      const { credit } = await queued(call);
      const date = (await call('GET', '/api/alerts')).body.rows.find((r: { id: string }) => r.id === credit.id).date;
      expect((await call('GET', '/api/alerts?kind=income')).body.shown).toBe(1);
      expect((await call('GET', `/api/alerts?from=${date}&to=${date}`)).body.rows.map((r: { id: string }) => r.id)).toEqual([credit.id]);
      expect((await call('GET', '/api/alerts?q=zzz-no-match')).body.shown).toBe(0);
      expect((await call('GET', '/api/alerts?from=yesterday')).status).toBe(400);
    });
  });
});

describe('round 4b: pages', () => {
  it('serves every money page with the shared editing script and leaves the market pages alone', async () => {
    const { store } = folderStore();
    await withServer(store, async (call) => {
      for (const page of ['transactions', 'accounts', 'spending', 'review', 'investments']) {
        const res = await call('GET', `/${page}`);
        expect(res.status).toBe(200);
        expect(res.body).toContain('/money-ui.js');
        expect(res.body).toContain('/money.css');
      }
    });
    expect(readFileSync(join(publicDir, 'review.html'), 'utf8')).toContain('Fetch a period');
    // AC-4b.9: Kuntal's uncommitted market-page work is not touched by this round.
    let base = '';
    try {
      base = execFileSync('git', ['merge-base', 'HEAD', 'origin/main'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    } catch {
      return; // not a git checkout (a packed copy): nothing to compare against
    }
    const changed = execFileSync('git', ['diff', '--name-only', base, '--', 'packages/dashboard/public/index.html', 'packages/dashboard/public/styles.css', 'packages/dashboard/public/app.js'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    expect(changed).toBe('');
  });
});
