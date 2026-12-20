import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createConnectorClient, type FetchLike } from '../connector/client.js';
import { FakeConnector } from '../connector/fake-connector.js';
import { DriveBackend } from './drive-backend.js';
import type { NewEvent } from './events.js';
import { FinanceStore, recentMonths } from './store.js';

// Every name and figure here is invented.

const dirs: string[] = [];
const stores: FinanceStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `ibud-${tag}-${Math.random().toString(36).slice(2)}-`));
  dirs.push(dir);
  return dir;
}

function clock(start = Date.UTC(2026, 11, 15, 9, 0, 0)) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    set: (ms: number) => {
      t = ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

const quiet = { warn: () => {} };

function account(id: string): NewEvent {
  return { entity: 'account', op: 'put', payload: { id, name: `Demo ${id}` } };
}

interface Opened {
  store: FinanceStore;
  cacheDir: string;
}

/** A store for one device over the fake Drive. Local-first unless `sync` is set. */
function open(
  fake: FakeConnector,
  c: ReturnType<typeof clock>,
  deviceId: string,
  opts: { cacheDir?: string; sync?: boolean; offline?: boolean; fetch?: FetchLike; flushDelayMs?: number } = {},
): Opened {
  const client = createConnectorClient({
    token: async () => fake.token,
    fetch: opts.fetch ?? fake.fetch,
    now: c.now,
    sleep: c.sleep,
    pacing: { callsPerMinute: 10_000 },
  });
  const cacheDir = opts.cacheDir ?? join(tempDir(`lf-${deviceId}`), '.finance-cache');
  const store = new FinanceStore({
    backend: new DriveBackend({ client, deviceId }),
    deviceId,
    cacheDir,
    now: c.now,
    logger: quiet,
    offline: opts.offline,
    // Flushes are started by hand in these tests unless a delay is given.
    localFirst: opts.sync ? false : { flushDelayMs: opts.flushDelayMs ?? 3_600_000 },
  });
  stores.push(store);
  return { store, cacheDir };
}

function accountIds(state: Awaited<ReturnType<FinanceStore['readAll']>>['state']): string[] {
  return [...state.account.keys()].sort();
}

/** Segment files (not folders, not device records) under a device's events folder in the fake Drive. */
function segmentFiles(fake: FakeConnector, deviceId: string): string[] {
  return fake.filePaths().filter((p) => p.includes(`/events/${deviceId}/`) && p.endsWith('.jsonl'));
}

describe('local-first store: reads', () => {
  it('answers every read from the cache, with no connector call', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const other = open(fake, c, 'dev-other', { sync: true });
    for (let i = 0; i < 3; i++) await other.store.append([account(`acc-${i}`)]);
    const me = open(fake, c, 'dev-me');
    expect((await me.store.refresh()).ok).toBe(true);

    const before = fake.calls.length;
    const reads = await Promise.all(Array.from({ length: 10 }, () => me.store.readAll()));
    expect(fake.calls.length).toBe(before);
    for (const r of reads) expect(accountIds(r.state)).toEqual(['acc-0', 'acc-1', 'acc-2']);
  });

  it('serves the cache after a restart, before any refresh', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const other = open(fake, c, 'dev-other', { sync: true });
    await other.store.append([account('acc-1')]);
    const first = open(fake, c, 'dev-me');
    await first.store.refresh();
    const before = fake.calls.length;
    const restarted = open(fake, c, 'dev-me', { cacheDir: first.cacheDir });
    const read = await restarted.store.readAll();
    expect(accountIds(read.state)).toEqual(['acc-1']);
    expect(read.sync.lastRefreshAt).not.toBeNull();
    expect(fake.calls.length).toBe(before);
  });
});

describe('local-first store: refresh', () => {
  it('runs one refresh for ten concurrent callers', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const other = open(fake, c, 'dev-other', { sync: true });
    await other.store.append([account('acc-1')]);
    const me = open(fake, c, 'dev-me');
    await me.store.refresh();

    // What one routine refresh costs.
    let mark = fake.calls.length;
    await me.store.refresh();
    const one = fake.calls.length - mark;

    mark = fake.calls.length;
    const reports = await Promise.all(Array.from({ length: 10 }, () => me.store.refresh()));
    expect(fake.calls.length - mark).toBe(one);
    expect(new Set(reports).size).toBe(1);
  });

  it('makes at most one call per device plus two when nothing is new, and finds a new segment from another device', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const other = open(fake, c, 'dev-other', { sync: true });
    await other.store.append([account('acc-other-1')]);
    const me = open(fake, c, 'dev-me');
    await me.store.append([account('acc-me-1')]);
    const first = await me.store.refresh();
    expect(first.full).toBe(true);
    expect(first.uploaded).toBe(1);

    c.advance(60_000);
    let mark = fake.calls.length;
    const routine = await me.store.refresh();
    const calls = fake.calls.slice(mark);
    expect(routine).toMatchObject({ ok: true, full: false, newSegments: 0 });
    expect(calls.length).toBeLessThanOrEqual(2 + 2); // two devices
    expect(new Set(calls.map((x) => x.tool))).toEqual(new Set(['list_files']));

    await other.store.append([account('acc-other-2')]);
    c.advance(60_000);
    mark = fake.calls.length;
    const next = await me.store.refresh();
    expect(next).toMatchObject({ ok: true, full: false, newSegments: 1 });
    expect(fake.calls.slice(mark).filter((x) => x.tool === 'fetch_file_text')).toHaveLength(1);
    expect(accountIds((await me.store.readAll()).state)).toEqual(['acc-me-1', 'acc-other-1', 'acc-other-2']);
  });

  it("finds a late upload into last month's folder without a full walk", async () => {
    const fake = new FakeConnector();
    const c = clock(Date.UTC(2026, 11, 30, 9, 0, 0));
    const other = open(fake, c, 'dev-other', { sync: true });
    await other.store.append([account('acc-december')]);
    const me = open(fake, c, 'dev-me');
    await me.store.append([account('acc-mine')]);

    // dev-other writes offline on 31 December ...
    c.set(Date.UTC(2026, 11, 31, 20, 0, 0));
    const offline = open(fake, c, 'dev-other', { sync: true, offline: true, cacheDir: other.cacheDir });
    await offline.store.append([account('acc-late')]);
    // ... this device walks the tree on 1 January and learns dev-other's 2026-12 folder ...
    c.set(Date.UTC(2027, 0, 1, 10, 0, 0));
    expect((await me.store.refresh()).full).toBe(true);
    // ... and dev-other uploads on 2 January, into its 2026-12 folder.
    c.set(Date.UTC(2027, 0, 2, 9, 0, 0));
    const online = open(fake, c, 'dev-other', { sync: true, cacheDir: other.cacheDir });
    expect(await online.store.flushOutbox()).toEqual({ uploaded: 1, remaining: 0 });
    expect(segmentFiles(fake, 'dev-other').filter((p) => p.includes('/2026-12/'))).toHaveLength(2);

    expect(recentMonths(c.now())).toEqual(['2027-01', '2026-12']);
    const report = await me.store.refresh();
    expect(report).toMatchObject({ full: false, newSegments: 1 });
    expect(accountIds((await me.store.readAll()).state)).toContain('acc-late');
  });

  it('walks the whole tree on request and at most once a day otherwise', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const me = open(fake, c, 'dev-me');
    await me.store.append([account('acc-1')]);
    expect((await me.store.refresh()).full).toBe(true);
    c.advance(5 * 60_000);
    expect((await me.store.refresh()).full).toBe(false);
    expect((await me.store.refresh({ full: true })).full).toBe(true);
    c.advance(23 * 3_600_000);
    expect((await me.store.refresh()).full).toBe(false);
    c.advance(3_600_000);
    expect((await me.store.refresh()).full).toBe(true);
  });

  it('keeps folder ids across a restart, so a restarted routine refresh looks nothing up again', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const me = open(fake, c, 'dev-me');
    await me.store.append([account('acc-1')]);
    await me.store.refresh();
    me.store.close();
    const restarted = open(fake, c, 'dev-me', { cacheDir: me.cacheDir });
    c.advance(60_000);
    const mark = fake.calls.length;
    const report = await restarted.store.refresh();
    expect(report.full).toBe(false);
    // One device: events folder listing, its current month, no older-month folders known for last month.
    expect(fake.calls.length - mark).toBeLessThanOrEqual(1 + 2);
    expect(fake.calls.slice(mark).some((x) => x.tool === 'list_accounts' || (x.tool === 'list_files' && x.args.name === 'Investment Buddy'))).toBe(false);
  });
});

describe('local-first store: writes', () => {
  it('returns at once, packs a burst of writes into one segment, and keeps it through a restart', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const me = open(fake, c, 'dev-me');
    await me.store.refresh(); // nothing yet
    const mark = fake.calls.length;
    for (let i = 0; i < 20; i++) {
      const result = await me.store.append([account(`acc-${String(i).padStart(2, '0')}`)]);
      expect(result.queued).toBe(true);
    }
    expect(fake.calls.length).toBe(mark);
    expect(accountIds((await me.store.readAll()).state)).toHaveLength(20);
    expect(me.store.syncStatus().outbox).toBe(20);

    // A restart before the upload: the outbox is on disk.
    const restarted = open(fake, c, 'dev-me', { cacheDir: me.cacheDir });
    expect(accountIds((await restarted.store.readAll()).state)).toHaveLength(20);

    const report = await restarted.store.refresh();
    expect(report).toMatchObject({ ok: true, uploaded: 1, waiting: 0 });
    const uploads = fake.calls.slice(mark).filter((x) => x.tool === 'upload_file' && String(x.args.filename).endsWith('.jsonl'));
    expect(uploads).toHaveLength(1);
    expect(segmentFiles(fake, 'dev-me')).toHaveLength(1);
    expect(accountIds((await restarted.store.readAll()).state)).toHaveLength(20);
  });

  it('shows written rows while their upload is still running', async () => {
    const fake = new FakeConnector();
    const c = clock();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let uploading = false;
    const gated: FetchLike = async (url, init) => {
      if (url.endsWith('/upload_file') && init.body.includes('"filename":"2')) {
        uploading = true;
        await gate;
      }
      return fake.fetch(url, init);
    };
    const me = open(fake, c, 'dev-me', { fetch: gated });
    for (let i = 0; i < 20; i++) await me.store.append([account(`acc-${i}`)]);
    const running = me.store.refresh();
    for (let i = 0; i < 100 && !uploading; i++) await new Promise((r) => setTimeout(r, 5));
    expect(uploading).toBe(true);
    const during = await me.store.readAll();
    expect(accountIds(during.state)).toHaveLength(20);
    expect(during.sync.refreshing).toBe(true);
    release();
    expect((await running).uploaded).toBe(1);
    expect(accountIds((await me.store.readAll()).state)).toHaveLength(20);
  });

  it('flushes by itself shortly after a write', async () => {
    const fake = new FakeConnector();
    const me = open(fake, clock(Date.now()), 'dev-me', { flushDelayMs: 20 });
    await me.store.append([account('acc-1')]);
    await me.store.append([account('acc-2')]);
    for (let i = 0; i < 200 && me.store.syncStatus().outbox > 0; i++) await new Promise((r) => setTimeout(r, 5));
    for (let i = 0; i < 200 && me.store.syncStatus().refreshing; i++) await new Promise((r) => setTimeout(r, 5));
    expect(me.store.syncStatus().outbox).toBe(0);
    expect(segmentFiles(fake, 'dev-me')).toHaveLength(1);
  });

  it('keeps each event once when an interrupted packing left a copy behind', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const me = open(fake, c, 'dev-me');
    await me.store.append([account('acc-1')]);
    await me.store.append([account('acc-2')]);
    const outbox = join(me.cacheDir, 'outbox');
    const [first] = readdirSync(outbox).sort();
    copyFileSync(join(outbox, first), join(outbox, first.replace('.jsonl', '').replace(/-(\d+)$/, (_m, n) => `-${String(Number(n) + 50).padStart(4, '0')}`) + '.jsonl'));
    expect(readdirSync(outbox)).toHaveLength(3);
    await me.store.refresh();
    const [file] = segmentFiles(fake, 'dev-me');
    const stored = [...fake.files.values()].find((f) => file.endsWith(f.name) && !f.isFolder);
    const ids = (stored?.content ?? '').trim().split('\n').map((l) => JSON.parse(l).id as string);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });
});

describe('local-first store: Drive unreachable', () => {
  it('answers from the cache, says it is offline, keeps writes, and recovers', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const other = open(fake, c, 'dev-other', { sync: true });
    await other.store.append([account('acc-1')]);
    const me = open(fake, c, 'dev-me');
    await me.store.refresh();

    fake.failNext('unreachable', 1_000);
    await me.store.append([account('acc-2')]);
    const failed = await me.store.refresh();
    expect(failed.ok).toBe(false);
    const read = await me.store.readAll();
    expect(accountIds(read.state)).toEqual(['acc-1', 'acc-2']);
    expect(read.sync).toMatchObject({ offline: true, outbox: 1, refreshing: false });
    expect(read.sync.lastError).toMatch(/did not answer/);

    fake.clearFailures();
    const back = await me.store.refresh();
    expect(back).toMatchObject({ ok: true, uploaded: 1, waiting: 0 });
    expect((await me.store.readAll()).sync).toMatchObject({ offline: false, outbox: 0 });
  });
});

describe('connector client: pages before Gmail', () => {
  function pacedClient(fake: FakeConnector, c: ReturnType<typeof clock>, pacing: Record<string, number>) {
    return createConnectorClient({ baseUrl: 'http://127.0.0.1:9903', token: async () => fake.token, fetch: fake.fetch, now: c.now, sleep: c.sleep, pacing });
  }

  it('leaves the reserved slots of each minute to high-priority calls', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const client = pacedClient(fake, c, { callsPerMinute: 4, reservedForHigh: 1 });
    const gmail = client.withPriority('low');
    const start = c.now();
    for (let i = 0; i < 3; i++) await gmail.call('search_mail', { accountId: 'acct-demo' });
    expect(c.now()).toBe(start);
    await client.call('list_accounts', {});
    expect(c.now()).toBe(start); // the reserved slot, no wait
    await gmail.call('search_mail', { accountId: 'acct-demo' });
    expect(c.now() - start).toBeGreaterThanOrEqual(60_000);
  });

  it('never lets a low-priority call take a slot while a high-priority call waits', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const client = pacedClient(fake, c, { callsPerMinute: 2, reservedForHigh: 0 });
    await client.call('list_accounts', {});
    await client.call('list_accounts', {});
    const mark = fake.calls.length;
    const high = client.call('list_files', { accountId: 'acct-demo' });
    const low = client.withPriority('low').call('search_mail', { accountId: 'acct-demo' });
    await Promise.all([high, low]);
    expect(fake.calls.slice(mark).map((x) => x.tool)).toEqual(['list_files', 'search_mail']);
  });
});
