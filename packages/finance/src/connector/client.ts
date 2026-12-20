/**
 * The one module that talks to connector-mcp (its localhost HTTP API,
 * `POST /tools/<tool>`). Nothing else in Investment Buddy opens a network
 * connection.
 *
 * - Loopback only: any host other than 127.0.0.1 or localhost is refused
 *   before a request is made.
 * - Only the tools Investment Buddy needs can be called: the five Drive
 *   tools of the store and `search_mail` (read-only) for bank alerts.
 * - Pacing: at most `callsPerMinute` calls in any minute (a call waits for a
 *   free slot). On QUOTA_EXCEEDED or HTTP 429 the client backs off: no call is
 *   made for 30 seconds, doubling on each further refusal, capped at 5 minutes,
 *   and reset by the next success.
 * - The bearer token is read at call time (CONNECTOR_MCP_TOKEN, else the
 *   macOS keychain item connector-mcp / http-api-token), kept in memory only,
 *   and never appears in an error message.
 */

import { execFile } from 'node:child_process';

export const ALLOWED_TOOLS = ['list_accounts', 'list_files', 'fetch_file_text', 'create_folder', 'upload_file', 'search_mail'] as const;
export type ConnectorTool = (typeof ALLOWED_TOOLS)[number];

export const DEFAULT_CONNECTOR_URL = 'http://127.0.0.1:9903';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

export interface PacingOptions {
  callsPerMinute: number;
  backoffStartMs: number;
  backoffMaxMs: number;
}

export const DEFAULT_PACING: PacingOptions = {
  callsPerMinute: 20,
  backoffStartMs: 30_000,
  backoffMaxMs: 300_000,
};

export type ConnectorErrorKind =
  | 'refused' // this client will not make the call (host or tool not allowed)
  | 'unreachable' // connector-mcp did not answer
  | 'rate-limited' // Google quota or HTTP 429; backing off
  | 'held' // connector-mcp held the call for the operator's approval; it did not run
  | 'auth' // the token was missing or refused
  | 'failed'; // the tool ran and failed

export class ConnectorError extends Error {
  constructor(
    readonly kind: ConnectorErrorKind,
    message: string,
    readonly details: { tool?: string; status?: number; code?: string; retryAfterMs?: number } = {},
  ) {
    super(message);
    this.name = 'ConnectorError';
  }
}

export interface ConnectorClient {
  call<T = Record<string, unknown>>(tool: ConnectorTool, args: Record<string, unknown>): Promise<T>;
}

export interface PacingStatus {
  callsInLastMinute: number;
  backoffMs: number;
  blockedUntil: number | null;
}

export interface PacedConnectorClient extends ConnectorClient {
  pacing(): PacingStatus;
}

export type TokenProvider = () => Promise<string>;
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  status: number;
  text(): Promise<string>;
}>;

export interface ConnectorClientOptions {
  baseUrl?: string;
  token?: TokenProvider;
  fetch?: FetchLike;
  pacing?: Partial<PacingOptions>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

/** Refuses anything but http(s) on 127.0.0.1 or localhost. Returns the base URL without a trailing slash. */
export function assertLoopback(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ConnectorError('refused', 'connector-mcp URL is not a URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConnectorError('refused', `connector-mcp URL must be http or https, not ${url.protocol}`);
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new ConnectorError('refused', `connector-mcp must be on this machine (127.0.0.1 or localhost); refusing host ${url.hostname}`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ConnectorError('refused', 'connector-mcp URL must not carry credentials, a query or a fragment');
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

/** CONNECTOR_MCP_TOKEN, else the keychain item; read once, then kept in memory. */
export function defaultTokenProvider(env: NodeJS.ProcessEnv = process.env): TokenProvider {
  let cached: string | null = null;
  return async () => {
    if (cached) return cached;
    const fromEnv = env.CONNECTOR_MCP_TOKEN?.trim();
    if (fromEnv) {
      cached = fromEnv;
      return cached;
    }
    const fromKeychain = await new Promise<string>((resolve, reject) => {
      execFile(
        'security',
        ['find-generic-password', '-s', 'connector-mcp', '-a', 'http-api-token', '-w'],
        { timeout: 120_000, encoding: 'utf8' },
        (err, stdout) => {
          if (err) reject(new ConnectorError('auth', 'could not read the connector-mcp token (set CONNECTOR_MCP_TOKEN or allow the keychain prompt)'));
          else resolve(stdout.trim());
        },
      );
    });
    if (!fromKeychain) throw new ConnectorError('auth', 'the connector-mcp token in the keychain is empty');
    cached = fromKeychain;
    return cached;
  };
}

function redact(text: string, secret: string | null): string {
  if (!secret) return text;
  return text.split(secret).join('[redacted]');
}

interface ToolBody {
  ok?: boolean;
  status?: string;
  error?: string;
  errorType?: string;
  message?: string;
  retryable?: boolean;
  providerError?: { category?: string };
  result?: unknown;
}

function isQuota(status: number, body: ToolBody): boolean {
  return status === 429 || body.providerError?.category === 'QUOTA_EXCEEDED' || body.errorType === 'QUOTA_EXCEEDED';
}

export function createConnectorClient(options: ConnectorClientOptions = {}): PacedConnectorClient {
  const base = assertLoopback(options.baseUrl ?? DEFAULT_CONNECTOR_URL);
  const pacing: PacingOptions = { ...DEFAULT_PACING, ...options.pacing };
  if (!(pacing.callsPerMinute >= 1)) throw new Error('callsPerMinute must be at least 1');
  const tokenOf = options.token ?? defaultTokenProvider();
  const doFetch: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeoutMs = options.timeoutMs ?? 60_000;

  const recent: number[] = [];
  let backoffMs = 0;
  let blockedUntil: number | null = null;

  function prune(t: number): void {
    while (recent.length && recent[0] <= t - 60_000) recent.shift();
  }

  async function takeSlot(): Promise<void> {
    for (;;) {
      const t = now();
      prune(t);
      if (recent.length < pacing.callsPerMinute) {
        recent.push(t);
        return;
      }
      await sleep(recent[0] + 60_000 - t);
    }
  }

  function backOff(tool: string, status: number): never {
    backoffMs = backoffMs ? Math.min(backoffMs * 2, pacing.backoffMaxMs) : pacing.backoffStartMs;
    blockedUntil = now() + backoffMs;
    throw new ConnectorError('rate-limited', `Google rate limit reached on ${tool}; waiting ${Math.round(backoffMs / 1000)}s before the next call`, {
      tool,
      status,
      code: 'QUOTA_EXCEEDED',
      retryAfterMs: backoffMs,
    });
  }

  async function call<T>(tool: ConnectorTool, args: Record<string, unknown>): Promise<T> {
    if (!(ALLOWED_TOOLS as readonly string[]).includes(tool)) {
      throw new ConnectorError('refused', `Investment Buddy does not call the connector tool "${String(tool)}"`, { tool });
    }
    if (blockedUntil !== null && now() < blockedUntil) {
      throw new ConnectorError('rate-limited', `backing off after a Google rate limit; next call in ${Math.ceil((blockedUntil - now()) / 1000)}s`, {
        tool,
        code: 'QUOTA_EXCEEDED',
        retryAfterMs: blockedUntil - now(),
      });
    }
    await takeSlot();
    const token = await tokenOf();
    let status: number;
    let text: string;
    try {
      const res = await doFetch(`${base}/tools/${encodeURIComponent(tool)}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = res.status;
      text = await res.text();
    } catch (err) {
      const reason = err instanceof Error ? redact(err.message, token) : 'no answer';
      throw new ConnectorError('unreachable', `connector-mcp did not answer ${tool}: ${reason}`, { tool });
    }
    let body: ToolBody;
    try {
      body = JSON.parse(text) as ToolBody;
    } catch {
      throw new ConnectorError('failed', `connector-mcp answered ${tool} with HTTP ${status} and no JSON`, { tool, status });
    }
    if (status === 202 || body.status === 'pending_approval') {
      throw new ConnectorError('held', `connector-mcp held ${tool} for approval; it did not run`, { tool, status, code: 'pending_approval' });
    }
    if (isQuota(status, body)) backOff(tool, status);
    if (status === 401) {
      throw new ConnectorError('auth', 'connector-mcp refused the token', { tool, status });
    }
    if (status !== 200 || body.ok !== true) {
      const code = body.errorType ?? body.error ?? 'unknown';
      const message = redact(typeof body.message === 'string' ? body.message : '', token).slice(0, 300);
      throw new ConnectorError('failed', `${tool} failed (HTTP ${status}, ${code})${message ? `: ${message}` : ''}`, { tool, status, code });
    }
    backoffMs = 0;
    blockedUntil = null;
    return body.result as T;
  }

  return {
    call,
    pacing: () => {
      prune(now());
      return { callsInLastMinute: recent.length, backoffMs, blockedUntil: blockedUntil !== null && now() < blockedUntil ? blockedUntil : null };
    },
  };
}
