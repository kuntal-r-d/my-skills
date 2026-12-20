import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALLOWED_TOOLS, ConnectorError, assertLoopback, createConnectorClient, type ConnectorTool } from './client.js';
import { FakeConnector } from './fake-connector.js';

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

function clientFor(fake: FakeConnector, c = clock(), pacing = {}) {
  return createConnectorClient({
    baseUrl: 'http://127.0.0.1:9903',
    token: async () => fake.token,
    fetch: fake.fetch,
    now: c.now,
    sleep: c.sleep,
    pacing,
  });
}

async function caught(p: Promise<unknown>): Promise<ConnectorError> {
  try {
    await p;
  } catch (err) {
    return err as ConnectorError;
  }
  throw new Error('expected a rejection');
}

describe('connector client: loopback only', () => {
  it('accepts 127.0.0.1 and localhost', () => {
    expect(assertLoopback('http://127.0.0.1:9903')).toBe('http://127.0.0.1:9903');
    expect(assertLoopback('http://localhost:9903/')).toBe('http://localhost:9903');
  });

  it.each([
    'http://10.0.0.5:9903',
    'http://example.com:9903',
    'http://127.0.0.1.example.com:9903',
    'http://[::1]:9903',
    'ftp://127.0.0.1:9903',
    'http://user:pass@127.0.0.1:9903',
    'http://127.0.0.1:9903/?next=http://example.com',
    'not a url',
  ])('refuses %s before any request', (url) => {
    const fake = new FakeConnector();
    expect(() => createConnectorClient({ baseUrl: url, fetch: fake.fetch, token: async () => fake.token })).toThrow(ConnectorError);
    expect(fake.requests).toBe(0);
  });
});

describe('connector client: tools', () => {
  it('calls an allowed tool and returns its result', async () => {
    const fake = new FakeConnector();
    const result = await clientFor(fake).call<{ accounts: unknown[] }>('list_accounts', {});
    expect(result.accounts).toHaveLength(1);
  });

  it('allows exactly the five Drive tools and search_mail, which is read-only', () => {
    expect([...ALLOWED_TOOLS].sort()).toEqual(['create_folder', 'fetch_file_text', 'list_accounts', 'list_files', 'search_mail', 'upload_file']);
  });

  it.each(['send_mail', 'forward_mail', 'delete_item', 'move_item', 'share_item', 'fetch_mail_message', 'label_mail', 'mark_read', 'gmail_archive'])(
    'refuses the tool %s without a request',
    async (tool) => {
      const fake = new FakeConnector();
      const err = await caught(clientFor(fake).call(tool as ConnectorTool, {}));
      expect(err.kind).toBe('refused');
      expect(fake.requests).toBe(0);
    },
  );

  it('reports a held write as held, not as success', async () => {
    const fake = new FakeConnector();
    fake.failNext('held', 1, ['create_folder']);
    const err = await caught(clientFor(fake).call('create_folder', { accountId: 'acct-demo', name: 'x' }));
    expect(err.kind).toBe('held');
  });
});

describe('connector client: pacing and backoff', () => {
  it('waits for a free slot once the per-minute budget is used', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const client = clientFor(fake, c, { callsPerMinute: 3 });
    const start = c.now();
    for (let i = 0; i < 3; i++) await client.call('list_accounts', {});
    expect(c.now()).toBe(start);
    await client.call('list_accounts', {});
    expect(c.now() - start).toBe(60_000);
    expect(fake.requests).toBe(4);
  });

  it('backs off 30s on QUOTA_EXCEEDED, doubling to a 5 minute cap, and resets on success', async () => {
    const fake = new FakeConnector();
    const c = clock();
    const client = clientFor(fake, c, { callsPerMinute: 1000 });
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      fake.failNext('quota', 1);
      const err = await caught(client.call('list_accounts', {}));
      expect(err.kind).toBe('rate-limited');
      waits.push(err.details.retryAfterMs ?? -1);
      // A call during the backoff makes no request.
      const before = fake.requests;
      const blocked = await caught(client.call('list_accounts', {}));
      expect(blocked.kind).toBe('rate-limited');
      expect(fake.requests).toBe(before);
      c.advance(client.pacing().backoffMs);
    }
    expect(waits).toEqual([30_000, 60_000, 120_000, 240_000, 300_000, 300_000]);
    await client.call('list_accounts', {});
    expect(client.pacing()).toMatchObject({ backoffMs: 0, blockedUntil: null });
  });

  it('treats HTTP 429 as a rate limit', async () => {
    const c = clock();
    const client = createConnectorClient({
      token: async () => 't',
      fetch: async () => ({ status: 429, text: async () => JSON.stringify({ ok: false, message: 'slow down' }) }),
      now: c.now,
      sleep: c.sleep,
    });
    expect((await caught(client.call('list_files', { accountId: 'a' }))).kind).toBe('rate-limited');
  });
});

describe('connector client: the token never leaks', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps the token out of every error message and every console line', async () => {
    const fake = new FakeConnector('secret-token-abc123');
    const logged: string[] = [];
    for (const level of ['log', 'warn', 'error', 'info', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '));
      });
    }
    const client = clientFor(fake, clock(), { callsPerMinute: 1000 });
    const errors: ConnectorError[] = [];
    fake.failNext('server-error', 1, null, `echo of Bearer ${fake.token}`);
    errors.push(await caught(client.call('list_files', { accountId: 'a' })));
    fake.failNext('unreachable', 1, null, `connect failed with ${fake.token}`);
    errors.push(await caught(client.call('list_files', { accountId: 'a' })));
    const wrongToken = createConnectorClient({ token: async () => 'wrong', fetch: fake.fetch });
    errors.push(await caught(wrongToken.call('list_files', { accountId: 'a' })));
    expect(errors.map((e) => e.kind)).toEqual(['failed', 'unreachable', 'auth']);
    for (const e of errors) {
      expect(e.message).not.toContain(fake.token);
      expect(JSON.stringify(e.details)).not.toContain(fake.token);
      expect(String(e.stack)).not.toContain(fake.token);
    }
    expect(logged.join('\n')).not.toContain(fake.token);
  });
});
