/**
 * Test double for connector-mcp's HTTP API with an in-memory Google Drive.
 * Plugs into the real connector client as its `fetch`, so the client's
 * pacing, backoff, loopback and token handling run unchanged in tests.
 * Not exported from the package entry; tests import it directly.
 */

import type { FetchLike } from './client.js';

export interface FakeFile {
  id: string;
  name: string;
  parentId: string | null;
  isFolder: boolean;
  mimeType: string;
  content: string | null;
}

export interface FakeCall {
  tool: string;
  args: Record<string, unknown>;
}

export type FakeFailure = 'quota' | 'unreachable' | 'held' | 'server-error';

export class FakeConnector {
  readonly token: string;
  readonly files = new Map<string, FakeFile>();
  readonly calls: FakeCall[] = [];
  /** Requests that reached the fake (including refused ones). */
  requests = 0;
  /** Reverse or shuffle list_files results, to prove order does not matter. */
  listOrder: 'created' | 'reversed' = 'created';
  accounts = [{ id: 'acct-demo', provider: 'google', identity: 'demo@example.invalid', kind: 'personal', area: 'personal' }];
  private nextId = 1;
  private failures: { tools: string[] | null; kind: FakeFailure; remaining: number; message?: string }[] = [];

  constructor(token = 'fake-token-not-real') {
    this.token = token;
  }

  /** The next `times` calls of these tools (or of any tool) fail this way. */
  failNext(kind: FakeFailure, times = 1, tools: string[] | null = null, message?: string): void {
    this.failures.push({ tools, kind, remaining: times, message });
  }

  clearFailures(): void {
    this.failures = [];
  }

  /** Path of a file from the drive root, for assertions. */
  pathOf(id: string): string {
    const parts: string[] = [];
    let current = this.files.get(id);
    while (current) {
      parts.unshift(current.name);
      current = current.parentId ? this.files.get(current.parentId) : undefined;
    }
    return parts.join('/');
  }

  filePaths(): string[] {
    return [...this.files.values()].filter((f) => !f.isFolder).map((f) => this.pathOf(f.id)).sort();
  }

  toolsCalled(): string[] {
    return [...new Set(this.calls.map((c) => c.tool))].sort();
  }

  private add(file: Omit<FakeFile, 'id'>): FakeFile {
    const created = { ...file, id: `f${String(this.nextId++).padStart(5, '0')}` };
    this.files.set(created.id, created);
    return created;
  }

  private respond(status: number, body: unknown) {
    return { status, text: async () => JSON.stringify(body) };
  }

  private takeFailure(tool: string) {
    const f = this.failures.find((x) => x.remaining > 0 && (x.tools === null || x.tools.includes(tool)));
    if (!f) return null;
    f.remaining -= 1;
    return f;
  }

  private present(f: FakeFile) {
    return {
      id: f.id,
      name: f.name,
      isFolder: f.isFolder,
      mimeType: f.mimeType,
      parentId: f.parentId,
      size: f.content === null ? null : Buffer.byteLength(f.content),
    };
  }

  readonly fetch: FetchLike = async (url, init) => {
    this.requests += 1;
    const parsed = new URL(url);
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') throw new TypeError('fake refuses non-loopback');
    const tool = decodeURIComponent(parsed.pathname.replace(/^\/tools\//, ''));
    if (init.headers.Authorization !== `Bearer ${this.token}`) {
      return this.respond(401, { ok: false, error: 'unauthorized', message: 'bad token' });
    }
    const args = JSON.parse(init.body) as Record<string, unknown>;
    this.calls.push({ tool, args });
    const failure = this.takeFailure(tool);
    if (failure) {
      if (failure.kind === 'unreachable') throw new TypeError(failure.message ?? 'fetch failed: connect ECONNREFUSED');
      if (failure.kind === 'quota') {
        return this.respond(502, {
          ok: false,
          tool,
          error: 'provider_error',
          errorType: 'BACKEND_UNAVAILABLE',
          message: failure.message ?? 'the Google Drive quota or rate limit was exceeded (HTTP 403); try again later',
          providerError: { category: 'QUOTA_EXCEEDED' },
        });
      }
      if (failure.kind === 'held') {
        return this.respond(202, { ok: false, tool, status: 'pending_approval', pendingActionId: 'p-1', message: 'held' });
      }
      return this.respond(500, { ok: false, tool, error: 'internal', errorType: 'internal', message: failure.message ?? 'boom' });
    }

    switch (tool) {
      case 'list_accounts':
        return this.respond(200, { ok: true, tool, result: { accounts: this.accounts } });
      case 'list_files': {
        const folder = args.folder as string | undefined;
        const name = (args.name as string | undefined)?.toLowerCase();
        const type = args.type as string | undefined;
        let matches = [...this.files.values()].filter(
          (f) =>
            (folder === undefined || f.parentId === folder) &&
            (name === undefined || f.name.toLowerCase().includes(name)) &&
            (type === undefined || (type === 'folder' ? f.isFolder : !f.isFolder)),
        );
        if (this.listOrder === 'reversed') matches = matches.reverse();
        const size = Number(args.maxResults ?? 50);
        const start = args.pageToken ? Number(args.pageToken) : 0;
        const page = matches.slice(start, start + size);
        const next = start + size < matches.length ? String(start + size) : null;
        return this.respond(200, {
          ok: true,
          tool,
          result: { accountId: args.accountId, provider: 'google', files: page.map((f) => this.present(f)), errors: [], total: page.length, nextPageToken: next },
        });
      }
      case 'fetch_file_text': {
        const f = this.files.get(String(args.fileId));
        if (!f) return this.respond(404, { ok: false, tool, error: 'not_found', errorType: 'NOT_FOUND', message: 'no such file' });
        const max = Number(args.maxLength ?? 50_000);
        const text = f.content ?? '';
        return this.respond(200, {
          ok: true,
          tool,
          result: {
            ...this.present(f),
            extractedText: text.slice(0, max),
            textExtractionStatus: 'SUCCESS',
            textExtractionReason: null,
            truncated: text.length > max,
            textLength: text.length,
            maxLength: max,
          },
        });
      }
      case 'create_folder': {
        const parentId = (args.parentFolderId as string | undefined) ?? null;
        const f = this.add({ name: String(args.name), parentId, isFolder: true, mimeType: 'application/vnd.google-apps.folder', content: null });
        return this.respond(200, { ok: true, tool, result: { accountId: args.accountId, provider: 'google_drive', id: f.id, nativeId: f.id, name: f.name, parentId } });
      }
      case 'upload_file': {
        const parentId = (args.parentFolderId as string | undefined) ?? null;
        const content = Buffer.from(String(args.content), 'base64').toString('utf8');
        const f = this.add({ name: String(args.filename), parentId, isFolder: false, mimeType: String(args.mimeType), content });
        return this.respond(200, { ok: true, tool, result: { accountId: args.accountId, provider: 'google_drive', id: f.id, nativeId: f.id, name: f.name, parentId } });
      }
      default:
        return this.respond(404, { ok: false, tool, error: 'unknown_tool', errorType: 'NOT_FOUND', message: `No tool named '${tool}'` });
    }
  };
}
