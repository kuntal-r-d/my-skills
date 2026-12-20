import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConnectorError, createConnectorClient } from '../connector/client.js';
import { driveIdAccount, driveRef, nativeDriveId } from '../connector/drive-ids.js';
import { FakeConnector } from '../connector/fake-connector.js';
import { DriveBackend } from './drive-backend.js';
import { stateSnapshot, type NewEvent } from './events.js';
import { loadOrCreateConfig, openFinanceStore, updateConfig } from './local.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `ibud-ids-${tag}-${Math.random().toString(36).slice(2)}-`));
  dirs.push(dir);
  return dir;
}

const quiet = { warn: () => {} };

function put(id: string): NewEvent {
  return { entity: 'account', op: 'put', payload: { id, name: `Account ${id}` } };
}

function clientFor(fake: FakeConnector) {
  return createConnectorClient({ token: async () => fake.token, fetch: fake.fetch, pacing: { callsPerMinute: 10_000 } });
}

function open(fake: FakeConnector, home: string, offline = false) {
  return openFinanceStore({ home, offline, fetch: fake.fetch, token: async () => fake.token, logger: quiet });
}

/** Every id argument the backend sent, by tool and argument. */
function idArgs(fake: FakeConnector) {
  const of = (tool: string, arg: string) =>
    fake.calls.filter((c) => c.tool === tool && c.args[arg] !== undefined).map((c) => String(c.args[arg]));
  return {
    listFolders: of('list_files', 'folder'),
    parents: [...of('create_folder', 'parentFolderId'), ...of('upload_file', 'parentFolderId')],
    fetched: of('fetch_file_text', 'fileId'),
  };
}

describe('Drive id forms', () => {
  it('derives the native id from a qualified id and leaves a native id alone', () => {
    expect(nativeDriveId('acct-1:google:drive:1AbC_d-E.f')).toBe('1AbC_d-E.f');
    expect(nativeDriveId('1AbC_d-E.f')).toBe('1AbC_d-E.f');
    expect(nativeDriveId('acct-1:google:drive:a%3Ab%25c')).toBe('a:b%c');
    expect(driveIdAccount('acct-1:google:drive:1AbC')).toBe('acct-1');
    expect(driveIdAccount('1AbC')).toBeNull();
  });

  it('prefers the nativeId a result carries', () => {
    expect(driveRef({ id: 'acct-1:google:drive:1AbC', nativeId: '1AbC' })).toEqual({ id: 'acct-1:google:drive:1AbC', nativeId: '1AbC' });
    expect(driveRef({ id: 'acct-1:google:drive:1XyZ' })).toEqual({ id: 'acct-1:google:drive:1XyZ', nativeId: '1XyZ' });
    expect(driveRef({ id: '1XyZ', nativeId: null })).toEqual({ id: '1XyZ', nativeId: '1XyZ' });
  });

  it('refuses malformed ids without echoing them', () => {
    for (const bad of ['', 'acct:other:thing', ':google:drive:1AbC', 'acct-1:google:drive:', 'acct-1:google:drive:a:b', 'acct-1:google:drive:a%2Fb']) {
      expect(() => nativeDriveId(bad)).toThrow();
      try {
        nativeDriveId(bad);
      } catch (e) {
        if (bad.length > 3) expect((e as Error).message).not.toContain(bad);
      }
    }
  });
});

describe('the fake connector is as strict as connector-mcp about ids', () => {
  it('answers list_files with a qualified folder id as NOT_FOUND folder_not_found, and a native one with its files', async () => {
    const fake = new FakeConnector();
    const client = clientFor(fake);
    const folder = await client.call<{ id: string; nativeId: string }>('create_folder', { accountId: 'acct-demo', name: 'Box' });
    expect(folder.id).toBe(`acct-demo:google:drive:${folder.nativeId}`);
    expect(folder.nativeId).not.toContain(':');

    const refused = client.call('list_files', { accountId: 'acct-demo', folder: folder.id });
    await expect(refused).rejects.toBeInstanceOf(ConnectorError);
    await expect(client.call('list_files', { accountId: 'acct-demo', folder: folder.id })).rejects.toThrow(/NOT_FOUND.*folder_not_found/);

    // The write tools take either form.
    await client.call('upload_file', { accountId: 'acct-demo', filename: 'a.txt', mimeType: 'text/plain', content: 'YQ==', parentFolderId: folder.id });
    await client.call('upload_file', { accountId: 'acct-demo', filename: 'b.txt', mimeType: 'text/plain', content: 'Yg==', parentFolderId: folder.nativeId });
    const listed = await client.call<{ files: { id: string; folderId: string; nativeId?: string }[] }>('list_files', {
      accountId: 'acct-demo',
      folder: folder.nativeId,
    });
    expect(listed.files).toHaveLength(2);
    for (const f of listed.files) {
      expect(f.id).toMatch(/^acct-demo:google:drive:/);
      expect(f.folderId).toBe(folder.nativeId);
      expect(f).not.toHaveProperty('nativeId');
    }
    // fetch_file_text takes the qualified id of a listing.
    const text = await client.call<{ extractedText: string }>('fetch_file_text', { accountId: 'acct-demo', fileId: listed.files[0].id });
    expect(['a', 'b']).toContain(text.extractedText);
  });
});

describe('the Drive backend sends list_files the native id', () => {
  it('lists folders by native id and writes and fetches by qualified id', async () => {
    const fake = new FakeConnector();
    const home = tempDir('forms');
    const { store } = open(fake, home);
    await store.append([put('acc-1')]);
    await store.append([put('acc-2')]);
    store.clearCache();
    const { store: fresh } = open(fake, home);
    expect([...(await fresh.readAll()).state.account.keys()].sort()).toEqual(['acc-1', 'acc-2']);

    const { listFolders, parents, fetched } = idArgs(fake);
    expect(listFolders.length).toBeGreaterThan(0);
    for (const id of listFolders) {
      expect(id).not.toContain(':');
      expect(fake.files.get(id)?.isFolder).toBe(true);
    }
    expect(parents.length).toBeGreaterThan(0);
    for (const id of parents) expect(id).toMatch(/^acct-demo:google:drive:/);
    expect(fetched).toHaveLength(2);
    for (const id of fetched) expect(id).toMatch(/^acct-demo:google:drive:/);
  });

  it.each(['qualified', 'native'] as const)(
    'accepts a recorded %s root folder id, creates no second root, and uploads the waiting outbox (the round 2 live check)',
    async (form) => {
      const fake = new FakeConnector();
      const client = clientFor(fake);
      const root = await client.call<{ id: string; nativeId: string }>('create_folder', { accountId: 'acct-demo', name: 'Investment Buddy' });
      const home = tempDir(`root-${form}`);
      loadOrCreateConfig(home);
      updateConfig(home, (c) => ({
        ...c,
        backend: 'connector',
        connector: { accountId: 'acct-demo', rootFolderId: form === 'qualified' ? root.id : root.nativeId },
      }));

      // A change made while connector-mcp could not be reached waits in the outbox.
      const { store: offline } = open(fake, home, true);
      await offline.append([put('acc-1')]);
      expect(offline.outboxSize()).toBe(1);

      // Online: the outbox uploads under the existing root.
      const { store } = open(fake, home);
      const first = await store.readAll();
      expect(store.outboxSize()).toBe(0);
      expect(first.sync).toMatchObject({ outbox: 0, offline: false, lastError: null });
      expect(fake.filePaths().filter((p) => p.startsWith('Investment Buddy/events/'))).toHaveLength(1);
      expect([...fake.files.values()].filter((f) => f.name === 'Investment Buddy')).toHaveLength(1);
      expect(loadOrCreateConfig(home).connector?.rootFolderId).toBe(form === 'qualified' ? root.id : root.nativeId);

      // A cache wipe brings the state back from Drive.
      const before = stateSnapshot(first.state);
      store.clearCache();
      const { store: fresh } = open(fake, home);
      expect(stateSnapshot((await fresh.readAll()).state)).toEqual(before);
      for (const id of idArgs(fake).listFolders) expect(id).not.toContain(':');
    },
  );

  it('refuses a recorded root folder of a different account than the recorded account', () => {
    const fake = new FakeConnector();
    expect(
      () =>
        new DriveBackend({
          client: clientFor(fake),
          deviceId: 'dev-aaaa',
          accountId: 'acct-demo',
          rootFolderId: 'acct-other:google:drive:1AbC',
        }),
    ).toThrow(/different account/);
  });

  it('reports a failed list_files instead of hiding it', async () => {
    const fake = new FakeConnector();
    const home = tempDir('gone');
    const { store } = open(fake, home);
    await store.append([put('acc-1')]);
    // The recorded root no longer exists in Drive: the error is NOT_FOUND, not an empty state.
    updateConfig(home, (c) => ({ ...c, connector: { ...c.connector, rootFolderId: 'acct-demo:google:drive:1Missing' } }));
    const { store: broken } = open(fake, home);
    broken.clearCache();
    const result = await broken.readAll().then(
      (r) => r.sync,
      (e: Error) => ({ lastError: e.message }),
    );
    expect(JSON.stringify(result)).toMatch(/folder_not_found/);
  });
});
