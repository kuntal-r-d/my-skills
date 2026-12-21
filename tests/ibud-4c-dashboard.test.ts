import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { alertSettingsOf, openFinanceStore, readLedger, type ConnectorClient, type FinanceStore } from '@stock-buddy/finance';
import { createAlertsRouter } from '../packages/dashboard/src/alerts.js';
import { createLedgerRouter } from '../packages/dashboard/src/ledger.js';

// Every account, figure, name and date here is invented.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = join(repoRoot, 'packages/dashboard/public');
const quiet = { warn: () => {} };
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function folderStore(): FinanceStore {
  const home = mkdtempSync(join(tmpdir(), `ibud-4c-dash-${Math.random().toString(36).slice(2)}-`));
  dirs.push(home);
  return openFinanceStore({ home, defaults: { backend: 'folder' }, logger: quiet }).store;
}

const bn = (text: string) => text.replace(/\d/g, (d) => String.fromCharCode(0x09e6 + Number(d)));
const dayAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
const dhakaDate = (iso: string) => new Date(Date.parse(iso) + 6 * 3_600_000).toISOString().slice(0, 10);

const RECEIPT_DATE = dayAgo(3);
const MAIL = [
  {
    id: 'demo-up-1',
    from: 'National Pension Authority <noreply@upension.gov.bd>',
    subject: 'সর্বজনীন পেনশনের টাকা গৃহীত হয়েছে',
    date: RECEIPT_DATE,
    bodyContentType: 'text/html',
    body: `<p>জনাব ডেমো ব্যক্তি,</p><p>সর্বজনীন পেনশনে আপনার জমাকৃত ${bn('2500')} টাকা গৃহীত হয়েছে।</p>`,
  },
];

const ATM_MAIL = [
  {
    id: 'demo-bc-1',
    from: 'BRAC Bank <noreply@bracbank.com>',
    subject: 'Transaction Alert for your BRAC Bank Debit Card',
    date: RECEIPT_DATE,
    bodyContentType: 'text/html',
    body: `<p>Dear Customer,</p><p>TK 3,000.00 withdrawn from A/C123456**4321 on ${dhakaDate(RECEIPT_DATE).slice(8, 10)}-${dhakaDate(RECEIPT_DATE).slice(5, 7)}-${dhakaDate(RECEIPT_DATE).slice(2, 4)} @ 09:10 PM from DEMO ROAD ATM DHAKA BD. Balance TK 1,111.11.</p>`,
  },
];

function fakeClient(mail: typeof MAIL): ConnectorClient {
  return {
    async call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
      if (tool === 'list_accounts') return { accounts: [{ id: 'acct-demo', provider: 'google' }] } as T;
      if (tool === 'search_mail') {
        const from = Date.parse(String(args.dateFrom));
        const to = Date.parse(String(args.dateTo));
        return { results: mail.filter((m) => m.from.includes(String(args.sender)) && Date.parse(m.date) >= from && Date.parse(m.date) <= to), nextPageToken: null } as T;
      }
      throw new Error(`unexpected tool ${tool}`);
    },
  } as ConnectorClient;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Caller = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;

async function withServer<T>(store: FinanceStore, fn: (call: Caller) => Promise<T>, mail = MAIL): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use(createLedgerRouter({ store, publicDir }));
  app.use(createAlertsRouter({ store, client: fakeClient(mail), publicDir }));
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

async function syncNow(call: Caller) {
  expect((await call('POST', '/api/alerts/sync', {})).status).toBe(202);
  for (let i = 0; i < 100; i++) {
    const job = await call('GET', '/api/alerts/sync');
    if (!job.body.running) return job.body;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('sync did not finish');
}

describe('round 4c on the review screen', () => {
  it('a pension receipt asks for its funding account, and mapping it saves the setting in the store', async () => {
    const store = folderStore();
    await withServer(store, async (call) => {
      const mtb = await call('POST', '/api/ledger/accounts', { name: 'Demo MTB', institution: 'Mutual Trust Bank', kind: 'bank', last4: '', openingBalance: '0', openingDate: '2026-01-01' });
      const job = await syncNow(call);
      expect(job.last.perSender.upension).toMatchObject({ queued: 1 });

      const before = await call('GET', '/api/alerts');
      expect(before.body.settings).toEqual({ pensionFundingAccountId: null });
      const [row] = before.body.rows;
      expect(row).toMatchObject({ institutionLabel: 'Universal Pension', accountMatch: 'no-funding', accountId: null, kind: 'transfer', amount: { minor: 250000 } });

      const mapped = await call('POST', `/api/alerts/${row.id}/map`, { accountId: mtb.body.id });
      expect(mapped.status).toBe(200);
      expect(alertSettingsOf(await store.readAll())).toEqual({ pensionFundingAccountId: mtb.body.id });

      const after = await call('GET', '/api/alerts');
      expect(after.body.settings).toEqual({ pensionFundingAccountId: mtb.body.id });
      expect(after.body.rows[0].accountId).toBe(mtb.body.id);

      const accepted = await call('POST', '/api/alerts/accept', { ids: [row.id] });
      expect(accepted.body).toMatchObject({ accepted: 1, transactions: 2 });
      const { ledger } = await readLedger(store);
      expect(ledger.accounts.map((a) => a.name)).toContain('Universal Pension');
    });
  });

  it('offers "link to existing" for a receipt entered by hand, and linking books nothing new', async () => {
    const store = folderStore();
    await withServer(store, async (call) => {
      const mtb = await call('POST', '/api/ledger/accounts', { name: 'Demo MTB', institution: 'Mutual Trust Bank', kind: 'bank', last4: '', openingBalance: '0', openingDate: '2026-01-01' });
      const settingsSaved = await call('POST', '/api/alerts/settings', { pensionFundingAccountId: mtb.body.id });
      expect(settingsSaved.status).toBe(200);
      expect(settingsSaved.body.undo).toBeTruthy();
      expect(alertSettingsOf(await store.readAll())).toEqual({ pensionFundingAccountId: mtb.body.id });
      expect((await call('POST', '/api/alerts/settings', { pensionFundingAccountId: 'acc-nope' })).status).toBe(400);
      const manual = await call('POST', '/api/ledger/transactions', {
        type: 'transfer',
        date: dhakaDate(RECEIPT_DATE),
        fromAccountId: mtb.body.id,
        toAccountId: '',
        amount: '2,500',
        payee: 'Universal Pension',
        tags: ['pension'],
      });
      expect(manual.status).toBe(201);
      await syncNow(call);

      const queue = await call('GET', '/api/alerts');
      const [row] = queue.body.rows;
      expect(row.accountMatch).toBe('setting');
      expect(row.duplicateOf).toMatchObject({ linkable: true });

      const linked = await call('POST', `/api/alerts/${row.id}/link`, { transactionId: row.duplicateOf.id });
      expect(linked.status).toBe(200);
      expect(linked.body).toMatchObject({ linked: 1 });
      const txs = (await readLedger(store)).ledger.transactions;
      expect(txs).toHaveLength(1);
      expect(txs[0]).toMatchObject({ source: 'manual', sourceRef: 'demo-up-1' });

      const again = await syncNow(call);
      expect(again.last.totals.queued).toBe(0);
      expect((await call('GET', '/api/alerts')).body.counts).toMatchObject({ pending: 0, accepted: 1 });
    });
  });

  it('a cash withdrawal is suggested Cash, offered before it exists and made by the accept', async () => {
    const store = folderStore();
    await withServer(
      store,
      async (call) => {
        await call('POST', '/api/ledger/accounts', { name: 'Demo BRAC', institution: 'BRAC Bank', kind: 'bank', last4: '4321', openingBalance: '0', openingDate: '2026-01-01' });
        await syncNow(call);
        const queue = await call('GET', '/api/alerts');
        const [row] = queue.body.rows;
        expect(row.categoryId).toBe('cat-expense-cash');
        expect(queue.body.categories.find((c: { id: string }) => c.id === 'cat-expense-cash')).toMatchObject({ name: 'Cash', kind: 'expense' });
        expect((await call('POST', '/api/alerts/accept', { ids: [row.id] })).body).toMatchObject({ accepted: 1, transactions: 1 });
        const { ledger } = await readLedger(store);
        expect(ledger.categories.filter((c) => c.name === 'Cash')).toHaveLength(1);
        expect(ledger.transactions[0].categoryId).toBe('cat-expense-cash');
      },
      ATM_MAIL,
    );
  });

  it('the review page offers the link button and the pension notes', () => {
    const js = readFileSync(join(publicDir, 'review.js'), 'utf8');
    expect(js).toContain('Link to existing');
    expect(js).toContain("'/link'");
    expect(js).toContain('no-funding');
  });
});
