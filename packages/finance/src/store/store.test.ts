import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createConnectorClient } from '../connector/client.js';
import { FakeConnector } from '../connector/fake-connector.js';
import { holdingsFromSeed } from '../holdings.js';
import { saveHoldings } from '../holdings-file.js';
import { FolderBackend, type SegmentBackend } from './backend.js';
import { DriveBackend } from './drive-backend.js';
import { SCHEMA_VERSION, stateSnapshot, type FinanceEvent, type NewEvent } from './events.js';
import { importLegacyHoldings, putHoldings, readHoldings } from './holdings-store.js';
import { loadOrCreateConfig, openFinanceStore } from './local.js';
import { encodeSegments, parseSegment, segmentName } from './segments.js';
import { FinanceStore } from './store.js';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `ibud-${tag}-${Math.random().toString(36).slice(2)}-`));
  dirs.push(dir);
  return dir;
}

function clock(start = Date.UTC(2026, 0, 10, 9, 0, 0)) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

const quiet = { warn: () => {} };

function put(id: string, extra: Record<string, unknown> = {}): NewEvent {
  return { entity: 'account', op: 'put', payload: { id, name: `Account ${id}`, ...extra } };
}

/** A backend whose listing comes back in a chosen order. */
function reordered(inner: SegmentBackend, order: 'reverse' | 'rotate'): SegmentBackend {
  return {
    kind: inner.kind,
    registerDevice: (r) => inner.registerDevice(r),
    readSegment: (r) => inner.readSegment(r),
    writeSegment: (n, t) => inner.writeSegment(n, t),
    listSegments: async () => {
      const refs = await inner.listSegments();
      if (order === 'reverse') return refs.reverse();
      return [...refs.slice(Math.floor(refs.length / 2)), ...refs.slice(0, Math.floor(refs.length / 2))];
    },
  };
}

function folderStore(root: string, deviceId: string, now: () => number, cacheDir = join(root, `.cache-${deviceId}`)) {
  return new FinanceStore({ backend: new FolderBackend(join(root, 'store'), deviceId), deviceId, cacheDir, now, logger: quiet });
}

function driveStore(fake: FakeConnector, home: string, deviceId: string, c: ReturnType<typeof clock>, rootFolderId?: string) {
  const client = createConnectorClient({ token: async () => fake.token, fetch: fake.fetch, now: c.now, sleep: c.sleep, pacing: { callsPerMinute: 10_000 } });
  const backend = new DriveBackend({ client, deviceId, rootFolderId: rootFolderId ?? null });
  return { client, backend, store: new FinanceStore({ backend, deviceId, cacheDir: join(home, '.finance-cache'), now: c.now, logger: quiet }) };
}

describe('segments', () => {
  it('names segments by timestamp and sequence, and splits large appends', () => {
    expect(segmentName('2026-12-20T14:50:12.345Z', 7)).toBe('20261220T145012345Z-0007.jsonl');
    const events: FinanceEvent[] = Array.from({ length: 50 }, (_, i) => ({
      id: `e${i}`,
      ts: '2026-01-01T00:00:00.000Z',
      deviceId: 'dev-a',
      schemaVersion: SCHEMA_VERSION,
      entity: 'account',
      op: 'put',
      payload: { id: `a${i}`, note: 'x'.repeat(100) },
    }));
    const chunks = encodeSegments(events, 1000);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(1000);
    expect(chunks.flatMap((c) => parseSegment(c, 'x').events).map((e) => e.id)).toEqual(events.map((e) => e.id));
  });
});

describe('FinanceStore', () => {
  it('AC-2.1 two devices writing interleaved events read the same state whatever the listing order', async () => {
    const root = tempDir('two-devices');
    const c = clock();
    const a = folderStore(root, 'dev-aaaa', c.now);
    const b = folderStore(root, 'dev-bbbb', c.now);
    await a.append([put('acc-1', { name: 'first' })]);
    await b.append([put('acc-1', { name: 'from b' }), put('acc-2')]);
    await a.append([put('acc-3')]);
    c.advance(1000);
    await b.append([{ entity: 'account', op: 'delete', payload: { id: 'acc-3' } }]);
    await a.append([put('acc-2', { name: 'a wins later' })]);
    // Same millisecond on both devices: the tie is broken by deviceId, then id.
    c.advance(1000);
    await b.append([put('acc-4', { name: 'b same ms' })]);
    await a.append([put('acc-4', { name: 'a same ms' })]);

    const snapshots = [];
    for (const order of ['reverse', 'rotate'] as const) {
      for (const deviceId of ['dev-aaaa', 'dev-bbbb', 'dev-cccc']) {
        const store = new FinanceStore({
          backend: reordered(new FolderBackend(join(root, 'store'), deviceId), order),
          deviceId,
          cacheDir: join(root, `.cache-read-${deviceId}-${order}`),
          now: c.now,
          logger: quiet,
        });
        snapshots.push(JSON.stringify(stateSnapshot((await store.readAll()).state)));
      }
    }
    expect(new Set(snapshots).size).toBe(1);
    const state = (await a.readAll()).state;
    expect(state.account.get('acc-1')?.payload.name).toBe('from b');
    expect(state.account.get('acc-2')?.payload.name).toBe('a wins later');
    expect(state.account.has('acc-3')).toBe(false);
    expect(state.account.get('acc-4')?.payload.name).toBe('b same ms');
  });

  it('AC-2.1 holds over the Drive backend too, with listings reversed', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const a = driveStore(fake, tempDir('drive-a'), 'dev-aaaa', c);
    const b = driveStore(fake, tempDir('drive-b'), 'dev-bbbb', c);
    await a.store.append([put('acc-1', { v: 1 })]);
    await b.store.append([put('acc-1', { v: 2 })]);
    c.advance(5);
    await a.store.append([put('acc-1', { v: 3 })]);
    const first = stateSnapshot((await driveStore(fake, tempDir('drive-r1'), 'dev-cccc', c).store.readAll()).state);
    fake.listOrder = 'reversed';
    const second = stateSnapshot((await driveStore(fake, tempDir('drive-r2'), 'dev-dddd', c).store.readAll()).state);
    expect(second).toEqual(first);
    expect(first.account['acc-1'].v).toBe(3);
  });

  it('AC-2.2 skips a truncated or unparsable line with a warning naming the file and line', async () => {
    const root = tempDir('corrupt');
    const c = clock();
    const store = folderStore(root, 'dev-aaaa', c.now);
    await store.append([put('acc-1')]);
    const good: FinanceEvent = {
      id: 'e-good',
      ts: '2026-01-10T09:00:00.500Z',
      deviceId: 'dev-bbbb',
      schemaVersion: 1,
      entity: 'account',
      op: 'put',
      payload: { id: 'acc-2' },
    };
    const dir = join(root, 'store/events/dev-bbbb/2026-01');
    mkdirSync(dir, { recursive: true });
    const name = '20260110T090000500Z-0001.jsonl';
    writeFileSync(
      join(dir, name),
      [JSON.stringify(good), '{"id":"e-cut","ts":"2026-01-10T09:00:0', JSON.stringify({ id: 'x', op: 'put' }), ''].join('\n'),
    );
    const warn = vi.fn();
    const reader = new FinanceStore({
      backend: new FolderBackend(join(root, 'store'), 'dev-cccc'),
      deviceId: 'dev-cccc',
      cacheDir: join(root, '.cache-reader'),
      now: c.now,
      logger: { warn },
    });
    const result = await reader.readAll();
    expect(result.state.account.has('acc-1')).toBe(true);
    expect(result.state.account.has('acc-2')).toBe(true);
    expect(result.warnings).toEqual([
      expect.objectContaining({ file: `events/dev-bbbb/2026-01/${name}`, line: 2 }),
      expect.objectContaining({ file: `events/dev-bbbb/2026-01/${name}`, line: 3 }),
    ]);
    expect(warn.mock.calls.map((call) => call[0]).join('\n')).toContain(`events/dev-bbbb/2026-01/${name} line 2`);
  });

  it('AC-2.3 a delete hides an entity and a later put restores it', async () => {
    const c = clock();
    const store = folderStore(tempDir('tombstone'), 'dev-aaaa', c.now);
    await store.append([put('acc-1', { name: 'one' })]);
    await store.append([{ entity: 'account', op: 'delete', payload: { id: 'acc-1' } }]);
    expect((await store.readAll()).state.account.has('acc-1')).toBe(false);
    await store.append([put('acc-1', { name: 'back' })]);
    expect((await store.readAll()).state.account.get('acc-1')?.payload.name).toBe('back');
  });

  it('AC-2.4 verify reports duplicate ids, unknown schema versions and future timestamps', async () => {
    const root = tempDir('verify');
    const c = clock();
    const store = folderStore(root, 'dev-aaaa', c.now);
    const { events } = await store.append([put('acc-1')]);
    const dir = join(root, 'store/events/dev-bbbb/2026-01');
    mkdirSync(dir, { recursive: true });
    const later = (ms: number) => new Date(c.now() + ms).toISOString();
    const foreign = (over: Partial<FinanceEvent>): FinanceEvent => ({
      id: 'e-x',
      ts: later(1),
      deviceId: 'dev-bbbb',
      schemaVersion: 1,
      entity: 'account',
      op: 'put',
      payload: { id: 'acc-9' },
      ...over,
    });
    writeFileSync(join(dir, '20260110T090000001Z-0001.jsonl'), `${JSON.stringify(foreign({ id: 'e-dup' }))}\n`);
    writeFileSync(join(dir, '20260110T090000002Z-0002.jsonl'), `${JSON.stringify(foreign({ id: 'e-dup' }))}\n`);
    writeFileSync(join(dir, '20260110T090000003Z-0003.jsonl'), `${JSON.stringify(foreign({ id: 'e-v2', schemaVersion: 2 }))}\n`);
    writeFileSync(join(dir, '20260110T090000004Z-0004.jsonl'), `${JSON.stringify(foreign({ id: 'e-future', ts: later(10 * 60_000) }))}\n`);
    writeFileSync(join(dir, '20260110T090000005Z-0005.jsonl'), `${JSON.stringify(foreign({ id: 'e-soon', ts: later(4 * 60_000) }))}\n`);

    const report = await store.verify();
    expect(report.ok).toBe(false);
    expect(report.duplicateIds).toEqual([
      { id: 'e-dup', files: ['events/dev-bbbb/2026-01/20260110T090000001Z-0001.jsonl', 'events/dev-bbbb/2026-01/20260110T090000002Z-0002.jsonl'] },
    ]);
    expect(report.unknownSchemaVersions).toEqual([expect.objectContaining({ id: 'e-v2', schemaVersion: 2 })]);
    expect(report.futureEvents.map((e) => e.id)).toEqual(['e-future']);
    expect(report.duplicateIds.map((d) => d.id)).not.toContain(events[0].id);
    // The unknown version is left out of the state.
    expect((await store.readAll()).state.account.get('acc-9')?.event.id).not.toBe('e-v2');

    const lenient = new FinanceStore({
      backend: new FolderBackend(join(root, 'store'), 'dev-aaaa'),
      deviceId: 'dev-aaaa',
      cacheDir: join(root, '.cache-lenient'),
      now: c.now,
      logger: quiet,
      maxFutureSkewMs: 15 * 60_000,
    });
    expect((await lenient.verify()).futureEvents).toEqual([]);
  });

  it('AC-2.4 verify passes a clean store', async () => {
    const c = clock();
    const store = folderStore(tempDir('verify-clean'), 'dev-aaaa', c.now);
    await store.append([put('acc-1'), put('acc-2')]);
    const report = await store.verify();
    expect(report).toMatchObject({ ok: true, events: 2, files: 1, duplicateIds: [], unknownSchemaVersions: [], futureEvents: [], misplacedEvents: [] });
  });

  it('AC-2.5 deleting the local cache and reloading from Drive gives identical state', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const home = tempDir('cache');
    const { store } = driveStore(fake, home, 'dev-aaaa', c);
    await store.append([put('acc-1'), put('acc-2')]);
    c.advance(10);
    await store.append([{ entity: 'account', op: 'delete', payload: { id: 'acc-2' } }, put('acc-3')]);
    const before = stateSnapshot((await store.readAll()).state);
    const fetchesBefore = fake.calls.filter((x) => x.tool === 'fetch_file_text').length;

    store.clearCache();
    expect(existsSync(join(home, '.finance-cache'))).toBe(false);
    const { store: fresh } = driveStore(fake, home, 'dev-aaaa', c);
    const after = stateSnapshot((await fresh.readAll()).state);
    expect(after).toEqual(before);
    expect(fake.calls.filter((x) => x.tool === 'fetch_file_text').length).toBe(fetchesBefore + 2);
    // A second read uses the rebuilt cache and fetches nothing.
    await fresh.readAll();
    expect(fake.calls.filter((x) => x.tool === 'fetch_file_text').length).toBe(fetchesBefore + 2);
  });

  it('AC-2.5 refuses to delete the cache while changes wait in the outbox', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const { store } = driveStore(fake, tempDir('cache-outbox'), 'dev-aaaa', c);
    fake.failNext('unreachable', 100);
    await store.append([put('acc-1')]);
    expect(() => store.clearCache()).toThrow(/waiting to sync/);
  });

  it('AC-2.6 writes only under its own device directory and calls only the five allowed tools', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const a = driveStore(fake, tempDir('own-a'), 'dev-aaaa', c);
    const b = driveStore(fake, tempDir('own-b'), 'dev-bbbb', c);
    await a.store.append([put('acc-1')]);
    await b.store.append([put('acc-2')]);
    await a.store.append([{ entity: 'account', op: 'delete', payload: { id: 'acc-2' } }]);
    await a.store.readAll();
    await a.store.verify();
    await b.store.readAll();

    expect(fake.toolsCalled()).toEqual(['create_folder', 'fetch_file_text', 'list_accounts', 'list_files', 'upload_file']);
    const paths = fake.filePaths();
    expect(paths).toEqual([
      'Investment Buddy/devices/dev-aaaa.json',
      'Investment Buddy/devices/dev-bbbb.json',
      expect.stringMatching(/^Investment Buddy\/events\/dev-aaaa\/2026-01\/\d{8}T\d{9}Z-\d{4}\.jsonl$/),
      expect.stringMatching(/^Investment Buddy\/events\/dev-aaaa\/2026-01\/\d{8}T\d{9}Z-\d{4}\.jsonl$/),
      expect.stringMatching(/^Investment Buddy\/events\/dev-bbbb\/2026-01\/\d{8}T\d{9}Z-\d{4}\.jsonl$/),
    ]);
    // Every segment holds only its own device's events.
    for (const f of fake.files.values()) {
      if (f.isFolder || !f.name.endsWith('.jsonl')) continue;
      const owner = fake.pathOf(f.id).split('/')[2];
      for (const e of parseSegment(f.content ?? '', f.name).events) expect(e.deviceId).toBe(owner);
    }
    // Every write names a parent inside the root folder.
    const root = [...fake.files.values()].find((f) => f.name === 'Investment Buddy' && f.parentId === null)!;
    for (const call of fake.calls.filter((x) => x.tool === 'upload_file' || x.tool === 'create_folder')) {
      const parent = call.args.parentFolderId as string | undefined;
      if (parent === undefined) {
        expect(call.args.name).toBe('Investment Buddy');
        continue;
      }
      expect(fake.pathOf(parent).startsWith('Investment Buddy')).toBe(true);
      expect(fake.get(parent)?.id === root.id || fake.pathOf(parent).startsWith('Investment Buddy/')).toBe(true);
    }
    // One root folder only, found by the second device rather than created again.
    expect([...fake.files.values()].filter((f) => f.name === 'Investment Buddy')).toHaveLength(1);
  });

  it('AC-2.6 the folder backend writes only under its own device directory', async () => {
    const root = tempDir('own-folder');
    const c = clock();
    await folderStore(root, 'dev-aaaa', c.now).append([put('acc-1')]);
    await folderStore(root, 'dev-bbbb', c.now).append([put('acc-2')]);
    expect(readdirSync(join(root, 'store/events')).sort()).toEqual(['dev-aaaa', 'dev-bbbb']);
    const backend = new FolderBackend(join(root, 'store'), 'dev-aaaa');
    const ref = await backend.writeSegment('20260110T090000000Z-0099.jsonl', '');
    expect(ref.key).toBe('events/dev-aaaa/2026-01/20260110T090000000Z-0099.jsonl');
    await expect(backend.registerDevice({ deviceId: 'dev-bbbb', registeredAt: 'x' })).rejects.toThrow(/only itself/);
  });

  it('AC-2.7 a rate-limited append lands in the outbox, backs off, and a later success uploads in order with no duplicates', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const { store, client } = driveStore(fake, tempDir('outbox'), 'dev-aaaa', c);
    await store.append([put('acc-0')]);
    expect(store.outboxSize()).toBe(0);

    fake.failNext('quota', 1, ['upload_file']);
    const first = await store.append([put('acc-1')]);
    expect(first.queued).toBe(true);
    expect(store.outboxSize()).toBe(1);
    expect(client.pacing().backoffMs).toBe(30_000);
    expect(store.syncStatus()).toMatchObject({ outbox: 1, offline: true });

    // Inside the backoff: no request is made, the next append queues behind the first.
    const requests = fake.requests;
    const second = await store.append([put('acc-2')]);
    expect(second.queued).toBe(true);
    expect(fake.requests).toBe(requests);
    expect(store.outboxSize()).toBe(2);

    // While offline the outbox still counts in what the page shows.
    const offlineRead = await store.readAll();
    expect([...offlineRead.state.account.keys()].sort()).toEqual(['acc-0', 'acc-1', 'acc-2']);

    c.advance(30_000);
    const third = await store.append([put('acc-3')]);
    expect(third.queued).toBe(false);
    expect(store.outboxSize()).toBe(0);
    expect(store.syncStatus()).toMatchObject({ outbox: 0, offline: false, lastError: null });

    // Segments that landed in Drive, in the order they were created.
    const names = [...fake.files.values()].filter((f) => f.name.endsWith('.jsonl')).map((f) => f.name);
    expect(names).toEqual([...names].sort());
    expect(names).toHaveLength(4);
    expect(names.slice(1)).toEqual([first.segments[0], second.segments[0], third.segments[0]]);
    expect(new Set(names).size).toBe(names.length);

    const report = await store.verify();
    expect(report.duplicateIds).toEqual([]);
    expect(report.events).toBe(4);
  });

  it('AC-2.7 an unreachable connector keeps entries in the outbox and never blocks entry', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const { store } = driveStore(fake, tempDir('unreachable'), 'dev-aaaa', c);
    fake.failNext('unreachable', 1000);
    for (let i = 0; i < 3; i++) expect((await store.append([put(`acc-${i}`)])).queued).toBe(true);
    const read = await store.readAll();
    expect(read.sync).toMatchObject({ outbox: 3, offline: true });
    expect(read.state.account.size).toBe(3);
    fake.clearFailures();
    expect(await store.flushOutbox()).toEqual({ uploaded: 3, remaining: 0 });
    expect((await store.verify()).duplicateIds).toEqual([]);
  });

  it('refuses malformed events', async () => {
    const store = folderStore(tempDir('bad'), 'dev-aaaa', clock().now);
    await expect(store.append([{ entity: 'nope' as never, op: 'put', payload: { id: 'x' } }])).rejects.toThrow(/unknown entity/);
    await expect(store.append([{ entity: 'account', op: 'put', payload: { id: '' } }])).rejects.toThrow(/needs an id/);
  });
});

describe('local config and holdings on the store', () => {
  it('keeps one device id across runs', () => {
    const home = tempDir('config');
    const first = loadOrCreateConfig(home);
    expect(first.deviceId).toMatch(/^dev-[0-9a-f]{12}$/);
    expect(loadOrCreateConfig(home).deviceId).toBe(first.deviceId);
    expect(openFinanceStore({ home, logger: quiet }).store.deviceId()).toBe(first.deviceId);
  });

  it('records the Drive root folder it created in the config', async () => {
    const fake = new FakeConnector();
    const home = tempDir('config-root');
    const { store } = openFinanceStore({ home, fetch: fake.fetch, token: async () => fake.token, logger: quiet });
    await store.append([put('acc-1')]);
    const config = loadOrCreateConfig(home);
    expect(config.connector?.accountId).toBe('acct-demo');
    expect(fake.get(config.connector!.rootFolderId!)?.name).toBe('Investment Buddy');
  });

  it('an offline-opened store only queues, for the dashboard to upload', async () => {
    const fake = new FakeConnector();
    const home = tempDir('offline');
    const { store } = openFinanceStore({ home, offline: true, fetch: fake.fetch, token: async () => fake.token, logger: quiet });
    expect((await store.append([put('acc-1')])).queued).toBe(true);
    expect(fake.requests).toBe(0);
    const { store: online } = openFinanceStore({ home, fetch: fake.fetch, token: async () => fake.token, logger: quiet });
    await online.readAll();
    expect(online.outboxSize()).toBe(0);
    expect(fake.filePaths().some((p) => p.includes('/events/'))).toBe(true);
  });

  it('AC-2.9 holdings round-trip through the store, and the round 1 file imports once', async () => {
    const seed = {
      holdings: [
        {
          id: 'demo-sip',
          fund: 'Demo Fund',
          kind: 'sip',
          deposits: [{ date: '2024-01-10', amountBdt: 1000 }],
          position: { asOf: '2025-01-10', units: 100, nav: 11, valueBdt: 1100 },
        },
      ],
    };
    const holdings = holdingsFromSeed(seed);
    const root = tempDir('holdings');
    const store = folderStore(root, 'dev-aaaa', clock().now);
    await putHoldings(store, holdings);
    expect(await readHoldings(store)).toEqual(holdings);

    const legacyDir = join(root, 'legacy');
    saveHoldings(legacyDir, holdings);
    const other = folderStore(tempDir('holdings-2'), 'dev-bbbb', clock().now);
    expect(await importLegacyHoldings(other, join(legacyDir, 'holdings.json'))).toEqual({ imported: 1, skipped: 0, alreadyDone: false });
    expect(await importLegacyHoldings(other, legacyDir)).toEqual({ imported: 0, skipped: 0, alreadyDone: true });
    expect(await readHoldings(other)).toEqual(holdings);
  });
});
