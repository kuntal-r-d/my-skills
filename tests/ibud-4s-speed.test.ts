import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DriveBackend,
  FinanceStore,
  createConnectorClient,
  loadOrCreateConfig,
  openFinanceStore,
  readLedger,
  type FetchLike,
  type OpenedStore,
} from '@stock-buddy/finance';
import { FakeConnector } from '../packages/finance/src/connector/fake-connector.js';
import { createAlertsRouter } from '../packages/dashboard/src/alerts.js';
import { createInvestmentsRouter } from '../packages/dashboard/src/investments.js';
import { createLedgerRouter } from '../packages/dashboard/src/ledger.js';
import { createRecordsRouter } from '../packages/dashboard/src/records.js';

// Every account, payee, figure and date here is invented.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = join(repoRoot, 'packages/dashboard/public');
const quiet = { warn: () => {} };
const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), `ibud-4s-${Math.random().toString(36).slice(2)}-`));
  dirs.push(home);
  return home;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A Gmail sync start two days back: a short read, a few calls per sender. */
const SINCE = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);

/** The fake connector behind a transport that can be slowed down or held. */
function slowConnector() {
  const fake = new FakeConnector();
  const control = { delayMs: 0 };
  const fetch: FetchLike = async (url, init) => {
    if (control.delayMs) await sleep(control.delayMs);
    return fake.fetch(url, init);
  };
  return { fake, control, fetch };
}

/** Another device writes `count` one-event segments to the fake Drive. */
async function otherDeviceWrites(fake: FakeConnector, count: number): Promise<void> {
  const client = createConnectorClient({ token: async () => fake.token, fetch: fake.fetch, pacing: { callsPerMinute: 1_000_000 } });
  const store = new FinanceStore({
    backend: new DriveBackend({ client, deviceId: 'dev-otherpc' }),
    deviceId: 'dev-otherpc',
    cacheDir: join(tempHome(), '.finance-cache'),
    logger: quiet,
  });
  await store.append([
    { entity: 'account', op: 'put', payload: { id: 'acc-demo', name: 'Demo bank', institution: 'Demo', kind: 'bank', last4: '0000', openingBalanceMinor: 0, openingDate: '2026-01-01', currency: 'BDT' } },
  ]);
  for (let i = 1; i < count; i++) {
    await store.append([
      {
        entity: 'transaction',
        op: 'put',
        payload: { id: `tx-demo-${i}`, date: '2026-12-01', time: null, accountId: 'acc-demo', amountMinor: 1000 + i, direction: 'out', categoryId: null, payee: `Demo shop ${i % 7}`, note: '', channel: 'card', transferId: null, source: 'manual', sourceRef: null, tags: [] },
      },
    ]);
  }
}

/** Fills this device's cache from the fake Drive with a fast client, as an earlier run of the dashboard would have. */
async function warmCache(fake: FakeConnector, home: string): Promise<void> {
  const { deviceId } = loadOrCreateConfig(home);
  const client = createConnectorClient({ token: async () => fake.token, fetch: fake.fetch, pacing: { callsPerMinute: 1_000_000 } });
  const store = new FinanceStore({ backend: new DriveBackend({ client, deviceId }), deviceId, cacheDir: join(home, '.finance-cache'), logger: quiet, localFirst: true });
  const report = await store.refresh();
  store.close();
  expect(report.ok).toBe(true);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Caller = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any; ms: number }>;

/** The dashboard's money routers over a local-first store, as server.ts wires them. */
async function dashboard(home: string, fetch: FetchLike, fake: FakeConnector, flushDelayMs = 3_600_000): Promise<{ opened: OpenedStore; call: Caller }> {
  const opened = openFinanceStore({ home, fetch, token: async () => fake.token, logger: quiet, localFirst: { flushDelayMs } });
  const { store } = opened;
  const app = express();
  app.use(express.json());
  app.use(createInvestmentsRouter({ store, publicDir }));
  app.use(createLedgerRouter({ store, publicDir }));
  app.use(createAlertsRouter({ store, client: opened.client, publicDir }));
  app.use(createRecordsRouter({ store }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  cleanups.push(async () => {
    store.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const call: Caller = async (method, path, body) => {
    const started = performance.now();
    const res = await globalThis.fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const type = res.headers.get('content-type') ?? '';
    const parsed = type.includes('json') ? await res.json() : await res.text();
    return { status: res.status, body: parsed, ms: performance.now() - started };
  };
  return { opened, call };
}

async function until(what: string, check: () => Promise<boolean> | boolean, timeoutMs = 20_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const MONEY_ROUTES = [
  '/investments',
  '/transactions',
  '/review',
  '/api/investments',
  '/api/ledger',
  '/api/ledger/transactions',
  '/api/spending',
  '/api/alerts',
  '/api/alerts/sync',
  '/api/records/transaction/deleted',
  '/api/records/transaction/tx-demo-7/history',
  '/api/finance/sync',
];

function demoMail(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `demo-mail-${i + 1}`,
    from: 'BRAC Bank Astha <astha@bracbank.com>',
    subject: 'Transaction completed successfully',
    date: new Date(Date.now() - (i + 1) * 3_600_000).toISOString(),
    bodyContentType: 'text/plain' as const,
    body: `Your BBL A/C: ****4321 has been Debited by Tk ${1_000 + i * 10}.00 for Fund Transfer.`,
  }));
}

describe('round 4 speed fix: pages never wait for Drive', () => {
  it('answers every money route in under 300 ms with 150 cached segments while a Gmail sync and a refresh run on a 1 s connector', async () => {
    const { fake, control, fetch } = slowConnector();
    fake.mail.push(...demoMail(6));
    await otherDeviceWrites(fake, 150);
    const home = tempHome();
    await warmCache(fake, home);
    const { opened, call } = await dashboard(home, fetch, fake);

    control.delayMs = 1_000;
    expect((await call('POST', '/api/alerts/sync', { since: SINCE })).status).toBe(202);
    expect((await call('POST', '/api/finance/refresh', {})).status).toBe(202);
    await sleep(50);
    expect(opened.store.syncStatus().refreshing).toBe(true);
    expect((await call('GET', '/api/alerts/sync')).body.running).toBe(true);

    for (const path of MONEY_ROUTES) {
      const res = await call('GET', path);
      expect(res.status, path).toBe(200);
      expect(res.ms, path).toBeLessThan(300);
    }
    const ledger = await call('GET', '/api/ledger/transactions');
    expect(JSON.stringify(ledger.body)).toContain('tx-demo-149');
    // Still running: the routes did not wait for them.
    expect(opened.store.syncStatus().refreshing || (await call('GET', '/api/alerts/sync')).body.running).toBe(true);

    control.delayMs = 0;
    await until('the refresh', () => !opened.store.syncStatus().refreshing);
    await until('the Gmail sync', async () => !(await call('GET', '/api/alerts/sync')).body.running);
  }, 60_000);

  it('runs at most one background refresh for ten concurrent requests', async () => {
    const { fake, control, fetch } = slowConnector();
    await otherDeviceWrites(fake, 5);
    const home = tempHome();
    await warmCache(fake, home);
    const { opened, call } = await dashboard(home, fetch, fake);

    // The cost of one routine refresh, measured first.
    let mark = fake.calls.length;
    await opened.store.refresh();
    const one = fake.calls.length - mark;
    expect(one).toBeGreaterThan(0);
    expect(one).toBeLessThanOrEqual(2 + 1); // one device has written

    control.delayMs = 100;
    mark = fake.calls.length;
    const requests = [
      ...Array.from({ length: 10 }, () => call('POST', '/api/finance/refresh', {})),
      ...Array.from({ length: 10 }, (_, i) => call('GET', MONEY_ROUTES[3 + (i % 8)])),
    ];
    const answers = await Promise.all(requests);
    for (const a of answers) expect([200, 202]).toContain(a.status);
    await until('the refresh', () => !opened.store.syncStatus().refreshing);
    expect(fake.calls.length - mark).toBe(one);
  }, 30_000);

  it('uploads one segment for twenty accepted review rows, shows them before the upload, and keeps them through a restart', async () => {
    const { fake, fetch } = slowConnector();
    fake.mail.push(...demoMail(20));
    const home = tempHome();
    // No pacing waits here: this test is about what reaches Drive, not about time.
    loadOrCreateConfig(home, { pacing: { callsPerMinute: 100_000 } });
    const first = await dashboard(home, fetch, fake);
    const acct = await first.call('POST', '/api/ledger/accounts', { name: 'Demo savings', institution: 'BRAC Bank', kind: 'bank', last4: '4321', openingBalance: '0', openingDate: '2026-01-01' });
    expect(acct.status).toBe(201);
    expect((await first.call('POST', '/api/alerts/sync', { since: SINCE })).status).toBe(202);
    await until('the Gmail sync', async () => !(await first.call('GET', '/api/alerts/sync')).body.running);
    const queue = await first.call('GET', '/api/alerts');
    expect(queue.body.counts.pending).toBe(20);
    expect((await first.opened.store.refresh()).waiting).toBe(0);

    const mark = fake.calls.length;
    const accepted = await first.call('POST', '/api/alerts/accept', { ids: queue.body.rows.map((r: { id: string }) => r.id) });
    expect(accepted.body).toMatchObject({ accepted: 20, transactions: 20 });
    expect(fake.calls.length).toBe(mark); // nothing went to Drive yet
    const listed = await first.call('GET', '/api/ledger/transactions');
    expect(JSON.stringify(listed.body).match(/"source":"alert"/g)).toHaveLength(20);

    // A restart before the upload keeps them (the outbox is on disk).
    first.opened.store.close();
    const second = await dashboard(home, fetch, fake);
    expect((await readLedger(second.opened.store)).ledger.transactions).toHaveLength(20);

    expect((await second.call('POST', '/api/finance/refresh', {})).status).toBe(202);
    await until('the upload', () => !second.opened.store.syncStatus().refreshing && second.opened.store.syncStatus().outbox === 0);
    const uploads = fake.calls.slice(mark).filter((c) => c.tool === 'upload_file' && String(c.args.filename).endsWith('.jsonl'));
    expect(uploads).toHaveLength(1);
    expect((await readLedger(second.opened.store)).ledger.transactions).toHaveLength(20);
  }, 30_000);

  it('keeps answering from the cache and says it is offline when Drive is unreachable', async () => {
    const { fake, fetch } = slowConnector();
    await otherDeviceWrites(fake, 3);
    const home = tempHome();
    await warmCache(fake, home);
    const { opened, call } = await dashboard(home, fetch, fake);
    fake.failNext('unreachable', 1_000);

    expect((await call('POST', '/api/finance/refresh', {})).status).toBe(202);
    await until('the refresh', () => !opened.store.syncStatus().refreshing);
    for (const path of MONEY_ROUTES) expect((await call('GET', path)).status, path).toBe(200);
    expect((await call('GET', '/api/finance/sync')).body).toMatchObject({ offline: true, localFirst: true });
    expect((await call('GET', '/api/ledger')).body.sync).toMatchObject({ offline: true });
    expect((await call('GET', '/api/investments')).body.sync).toMatchObject({ offline: true });
    expect(JSON.stringify((await call('GET', '/api/ledger/transactions')).body)).toContain('tx-demo-2');
  }, 30_000);
});

describe('round 4 speed fix: the page side', () => {
  it('mounts the store strip on every money page', async () => {
    const { readFileSync } = await import('node:fs');
    for (const name of ['investments.js', 'transactions.js', 'accounts.js', 'spending.js', 'review.js']) {
      expect(readFileSync(join(publicDir, name), 'utf8'), name).toContain('I.storeStrip(load)');
    }
    const common = readFileSync(join(publicDir, 'ledger-common.js'), 'utf8');
    expect(common).toContain("'/api/finance/refresh'");
    expect(common).toContain('Synced at ');
    expect(common).toContain('Offline, showing saved data');
  });
});
