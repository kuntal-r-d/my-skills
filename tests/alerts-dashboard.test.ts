import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { openFinanceStore, readLedger, type ConnectorClient, type FinanceStore } from '@stock-buddy/finance';
import { createAlertsRouter } from '../packages/dashboard/src/alerts.js';
import { createLedgerRouter } from '../packages/dashboard/src/ledger.js';

// Every account, payee, figure and date here is invented.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = join(repoRoot, 'packages/dashboard/public');
const quiet = { warn: () => {} };
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function folderStore(): FinanceStore {
  const home = mkdtempSync(join(tmpdir(), `ibud-alerts-dash-${Math.random().toString(36).slice(2)}-`));
  dirs.push(home);
  return openFinanceStore({ home, defaults: { backend: 'folder' }, logger: quiet }).store;
}

const MAIL = [
  {
    id: 'demo-1',
    from: 'BRAC Bank Astha <astha@bracbank.com>',
    subject: 'Transaction completed successfully',
    date: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    bodyContentType: 'text/plain',
    body: 'Your BBL A/C: ****4321 has been Debited by Tk 1,500.00 for Fund Transfer.',
  },
  {
    id: 'demo-2',
    from: 'BRAC Bank Astha <astha@bracbank.com>',
    subject: 'Transaction completed successfully',
    date: new Date(Date.now() - 86_400_000).toISOString(),
    bodyContentType: 'text/plain',
    body: 'Your BBL A/C: ****4321 has been Credited by Tk 900.00.',
  },
];

/** A stand-in for connector-mcp: list_accounts and search_mail only, synthetic mail. */
function fakeClient(calls: string[]): ConnectorClient {
  return {
    async call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
      calls.push(tool);
      if (tool === 'list_accounts') return { accounts: [{ id: 'acct-demo', provider: 'google' }] } as T;
      if (tool === 'search_mail') {
        const from = Date.parse(String(args.dateFrom));
        const to = Date.parse(String(args.dateTo));
        const results = MAIL.filter((m) => m.from.includes(String(args.sender)) && Date.parse(m.date) >= from && Date.parse(m.date) <= to);
        return { results, nextPageToken: null } as T;
      }
      throw new Error(`unexpected tool ${tool}`);
    },
  } as ConnectorClient;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Caller = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;

async function withServer<T>(store: FinanceStore, client: ConnectorClient, fn: (call: Caller) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use(createLedgerRouter({ store, publicDir }));
  app.use(createAlertsRouter({ store, client, publicDir }));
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

async function waitForSync(call: Caller) {
  for (let i = 0; i < 100; i++) {
    const job = await call('GET', '/api/alerts/sync');
    if (!job.body.running) return job.body;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('sync did not finish');
}

describe('review screen', () => {
  it('serves the page and links it from every money page', async () => {
    await withServer(folderStore(), fakeClient([]), async (call) => {
      const page = await call('GET', '/review');
      expect(page.status).toBe(200);
      expect(page.body).toContain('Sync from Gmail');
    });
    for (const name of ['index.html', 'investments.html', 'transactions.html', 'accounts.html', 'spending.html', 'review.html']) {
      expect(readFileSync(join(publicDir, name), 'utf8')).toContain('href="/review"');
    }
    expect(readFileSync(join(publicDir, 'accounts.html'), 'utf8')).toMatch(/credit card's balance is what you owe/);
  });

  it('syncs in the background, then accepts and skips rows; only accepted rows reach the ledger', async () => {
    const store = folderStore();
    const calls: string[] = [];
    await withServer(store, fakeClient(calls), async (call) => {
      const acct = await call('POST', '/api/ledger/accounts', { name: 'Demo savings', institution: 'BRAC Bank', kind: 'bank', last4: '4321', openingBalance: '0', openingDate: '2026-01-01' });
      expect(acct.status).toBe(201);

      const started = await call('POST', '/api/alerts/sync', {});
      expect(started.status).toBe(202);
      const job = await waitForSync(call);
      expect(job.last).toMatchObject({ status: 'done', totals: { queued: 2, messages: 2 } });
      expect(new Set(calls)).toEqual(new Set(['list_accounts', 'search_mail']));

      const queue = await call('GET', '/api/alerts');
      expect(queue.body.counts).toMatchObject({ pending: 2 });
      expect(queue.body.lastSync).not.toBeNull();
      const [debit, credit] = [...queue.body.rows].sort((a: { direction: string }, b: { direction: string }) => (a.direction === 'out' ? -1 : 1));
      expect(debit).toMatchObject({ accountName: 'Demo savings', accountMatch: 'matched', amount: { minor: 150000 } });

      const bad = await call('POST', '/api/alerts/accept', { ids: ['rev-nope'] });
      expect(bad.status).toBe(404);

      const skipped = await call('POST', '/api/alerts/skip', { ids: [credit.id] });
      expect(skipped.body).toMatchObject({ skipped: 1 });
      expect((await readLedger(store)).ledger.transactions).toHaveLength(0);

      const accepted = await call('POST', '/api/alerts/accept', { ids: [debit.id], edits: { [debit.id]: { payee: 'Demo landlord', categoryId: 'cat-expense-housing' } } });
      expect(accepted.status).toBe(200);
      expect(accepted.body).toMatchObject({ accepted: 1, transactions: 1 });
      const txs = (await readLedger(store)).ledger.transactions;
      expect(txs).toHaveLength(1);
      expect(txs[0]).toMatchObject({ source: 'alert', sourceRef: 'demo-1', payee: 'Demo landlord' });

      const after = await call('GET', '/api/alerts');
      expect(after.body.counts).toMatchObject({ pending: 0, accepted: 1, skipped: 1 });

      // A second sync queues nothing new.
      await call('POST', '/api/alerts/sync', {});
      const again = await waitForSync(call);
      expect(again.last.totals.queued).toBe(0);
    });
  });

  it('refuses a second sync while one is running', async () => {
    const store = folderStore();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const app = express();
    app.use(express.json());
    app.use(
      createAlertsRouter({
        store,
        client: fakeClient([]),
        publicDir,
        sync: async () => {
          await gate;
          return { status: 'done', error: null, startedAt: '', finishedAt: '', seconds: 0, perSender: {}, totals: { messages: 0, queued: 0, warnings: 0, skippedSecurity: 0, skippedOther: 0, alreadySeen: 0 } };
        },
      }),
    );
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const { port } = server.address() as AddressInfo;
    const post = () => fetch(`http://127.0.0.1:${port}/api/alerts/sync`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    try {
      expect((await post()).status).toBe(202);
      expect((await post()).status).toBe(409);
      release();
      await new Promise((r) => setTimeout(r, 20));
      expect((await post()).status).toBe(202);
    } finally {
      release();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('adds and deletes category rules, and refuses bad input', async () => {
    await withServer(folderStore(), fakeClient([]), async (call) => {
      const rule = await call('POST', '/api/alerts/rules', { contains: 'demo mart', field: 'payee', categoryId: 'cat-expense-food-and-groceries' });
      expect(rule.status).toBe(201);
      expect((await call('POST', '/api/alerts/rules', { contains: '', categoryId: 'cat-expense-housing' })).status).toBe(400);
      expect((await call('POST', '/api/alerts/sync', { since: 'yesterday' })).status).toBe(400);
      expect((await call('DELETE', `/api/alerts/rules/${rule.body.id}`)).body).toMatchObject({ deleted: 1 });
      expect((await call('DELETE', `/api/alerts/rules/${rule.body.id}`)).status).toBe(404);
    });
  });
});
