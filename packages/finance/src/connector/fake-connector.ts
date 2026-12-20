/**
 * Test double for connector-mcp's HTTP API with an in-memory Google Drive.
 * Plugs into the real connector client as its `fetch`, so the client's
 * pacing, backoff, loopback and token handling run unchanged in tests.
 * Not exported from the package entry; tests import it directly.
 *
 * Ids behave like the real connector's (see drive-ids.ts): files are stored by
 * a Drive-style native id; results carry the account-qualified `id`
 * (`<accountId>:google:drive:<nativeId>`), create_folder and upload_file also
 * `nativeId`, list_files `folderId` and `parentId` (native) but no `nativeId`.
 * The write tools and fetch_file_text accept either form; list_files' `folder`
 * accepts only the native id and answers a qualified one with NOT_FOUND
 * folder_not_found, as connector-mcp does.
 */

import type { FetchLike } from './client.js';

export interface FakeFile {
  /** The native (Drive) id. */
  id: string;
  name: string;
  /** The parent's native id. */
  parentId: string | null;
  isFolder: boolean;
  mimeType: string;
  content: string | null;
}

const QUALIFIED_MARKER = ':google:drive:';

export interface FakeCall {
  tool: string;
  args: Record<string, unknown>;
}

export type FakeFailure = 'quota' | 'unreachable' | 'held' | 'server-error';

/** A message in the fake mailbox, as search_mail returns it. Synthetic only. */
export interface FakeMail {
  id: string;
  from: string;
  subject: string;
  /** ISO-8601 UTC. */
  date: string;
  body: string;
  bodyContentType: 'text/plain' | 'text/html';
}

export class FakeConnector {
  readonly token: string;
  readonly files = new Map<string, FakeFile>();
  /** The fake Gmail mailbox searched by search_mail. */
  readonly mail: FakeMail[] = [];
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

  /** The account-qualified id of a native id, as the real connector builds it. */
  qualified(nativeId: string, accountId = this.accounts[0].id): string {
    return `${accountId}${QUALIFIED_MARKER}${nativeId.replaceAll('%', '%25').replaceAll(':', '%3A')}`;
  }

  /** A file by either id form (the qualified one must name a known account). */
  get(id: string): FakeFile | undefined {
    const native = this.toNative(id);
    return native === null ? undefined : this.files.get(native);
  }

  /** The native id behind either form, or null for a qualified id of an unknown account. */
  private toNative(id: string): string | null {
    const at = id.indexOf(QUALIFIED_MARKER);
    if (at < 0) return id;
    if (!this.accounts.some((a) => a.id === id.slice(0, at))) return null;
    return id.slice(at + QUALIFIED_MARKER.length).replaceAll('%3A', ':').replaceAll('%25', '%');
  }

  /** Path of a file from the drive root, for assertions. Either id form. */
  pathOf(id: string): string {
    const parts: string[] = [];
    let current = this.get(id);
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
    // Drive-style native ids: letters and digits, no colon.
    const created = { ...file, id: `1FaKe${String(this.nextId++).padStart(5, '0')}xYz` };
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

  /** A list_files entry: qualified id, native folderId and parentId, no nativeId. */
  private present(f: FakeFile, accountId: string) {
    return {
      id: this.qualified(f.id, accountId),
      name: f.name,
      folderId: f.parentId,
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
        // Like Drive behind connector-mcp: the folder filter is a Drive file id, looked up as given.
        if (folder !== undefined && !this.files.get(folder)?.isFolder) {
          return this.respond(404, {
            ok: false,
            tool,
            error: 'provider_error',
            errorType: 'NOT_FOUND',
            code: 'provider_error',
            message: 'folder_not_found: no folder with this id exists',
          });
        }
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
          result: {
            accountId: args.accountId,
            provider: 'google',
            files: page.map((f) => this.present(f, String(args.accountId))),
            errors: [],
            total: page.length,
            nextPageToken: next,
          },
        });
      }
      case 'fetch_file_text': {
        const f = this.get(String(args.fileId));
        if (!f) return this.respond(404, { ok: false, tool, error: 'not_found', errorType: 'NOT_FOUND', message: 'no such file' });
        const max = Number(args.maxLength ?? 50_000);
        const text = f.content ?? '';
        return this.respond(200, {
          ok: true,
          tool,
          result: {
            ...this.present(f, String(args.accountId)),
            extractedText: text.slice(0, max),
            textExtractionStatus: 'SUCCESS',
            textExtractionReason: null,
            truncated: text.length > max,
            textLength: text.length,
            maxLength: max,
          },
        });
      }
      case 'create_folder':
      case 'upload_file': {
        // Either id form names the parent; an unknown one is NOT_FOUND.
        let parentId: string | null = null;
        if (args.parentFolderId !== undefined) {
          const parent = this.get(String(args.parentFolderId));
          if (!parent?.isFolder) {
            return this.respond(404, { ok: false, tool, error: 'provider_error', errorType: 'NOT_FOUND', message: 'the parent folder was not found' });
          }
          parentId = parent.id;
        }
        const f =
          tool === 'create_folder'
            ? this.add({ name: String(args.name), parentId, isFolder: true, mimeType: 'application/vnd.google-apps.folder', content: null })
            : this.add({
                name: String(args.filename),
                parentId,
                isFolder: false,
                mimeType: String(args.mimeType),
                content: Buffer.from(String(args.content), 'base64').toString('utf8'),
              });
        return this.respond(200, {
          ok: true,
          tool,
          result: {
            accountId: args.accountId,
            provider: 'google_drive',
            id: this.qualified(f.id, String(args.accountId)),
            nativeId: f.id,
            name: f.name,
            parentId,
          },
        });
      }
      case 'search_mail': {
        // Like connector-mcp: AND of the criteria, newest first, paged; bodies come with the results.
        const has = (field: string, needle: unknown) => needle === undefined || field.toLowerCase().includes(String(needle).toLowerCase());
        const fromMs = args.dateFrom ? Date.parse(String(args.dateFrom)) : -Infinity;
        const toMs = args.dateTo ? Date.parse(String(args.dateTo)) : Infinity;
        const matches = this.mail
          .filter((m) => has(m.from, args.sender) && has(m.subject, args.subject) && (args.keyword === undefined || has(`${m.subject} ${m.body}`, args.keyword)))
          .filter((m) => Date.parse(m.date) >= fromMs && Date.parse(m.date) <= toMs)
          .sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
        const size = Number(args.maxResults ?? 20);
        const start = args.pageToken ? Number(args.pageToken) : 0;
        const page = matches.slice(start, start + size);
        return this.respond(200, {
          ok: true,
          tool,
          result: {
            accountId: args.accountId,
            provider: 'google',
            results: page.map((m) => ({ ...m, to: ['demo@example.invalid'], bodySnippet: m.body.slice(0, 40), isRead: true, attachments: [] })),
            nextPageToken: start + size < matches.length ? String(start + size) : null,
            totalEstimate: matches.length,
          },
        });
      }
      default:
        return this.respond(404, { ok: false, tool, error: 'unknown_tool', errorType: 'NOT_FOUND', message: `No tool named '${tool}'` });
    }
  };
}
