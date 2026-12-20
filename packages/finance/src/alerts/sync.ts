/**
 * syncAlerts: reads bank alert emails through connector-mcp's search_mail
 * (read-only), parses them, and puts the rows in the review queue. It never
 * writes to the ledger.
 *
 * - Each sender has a `syncCursor` ("alerts-<sender>") holding the instant up
 *   to which its mail has been read. The job walks forward from there in
 *   windows (7 days by default); each window's rows and the advanced cursor
 *   are written in one append, so an interruption or a rate limit loses at
 *   most the window in progress, which the next run reads again. A window
 *   boundary may show a message twice; rows are keyed by the Gmail message
 *   id, so nothing is queued twice.
 * - Subjects that are codes, PINs, verification or promotions are skipped
 *   before the body is looked at. Alert bodies come with the search results,
 *   so fetch_mail_message is never called.
 * - Bodies stay in memory. Progress and the report carry counts only.
 */

import { ConnectorError, type ConnectorClient, type PacingStatus } from '../connector/client.js';
import { entitiesOf, type EventPayload, type NewEvent } from '../store/events.js';
import type { FinanceStoreApi } from '../store/store.js';
import { itemFromRow, warningItem, type ReviewItem } from './review.js';
import { SENDER_PARSERS } from './senders/index.js';
import { genericSkip } from './skip.js';
import { isSkip, type AlertMessage, type SenderParser } from './types.js';

export const DEFAULT_SINCE_DAYS = 30;
export const DEFAULT_WINDOW_DAYS = 7;
export const PAGE_SIZE = 40;
const DAY_MS = 86_400_000;

export interface SyncCursor {
  id: string;
  kind: 'alerts';
  senderId: string;
  /** Every message of this sender received before this instant has been read. */
  syncedThrough: string;
  updatedAt: string;
}

export function cursorId(senderId: string): string {
  return `alerts-${senderId}`;
}

export interface SenderCounts {
  messages: number;
  queued: number;
  warnings: number;
  /** Codes, PINs, verification and promotions: skipped on the subject. */
  skippedSecurity: number;
  /** Not a transaction (logins, new beneficiaries, statements and so on). */
  skippedOther: number;
  /** Already queued or booked. */
  alreadySeen: number;
}

export interface SyncProgress {
  senderId: string;
  label: string;
  windowFrom: string;
  windowTo: string;
  counts: SenderCounts;
  pacing: PacingStatus | null;
  /** Set while waiting out a Google rate limit. */
  waitingMs: number | null;
}

export interface SyncReport {
  status: 'done' | 'paused' | 'failed';
  /** Why the run stopped early; never contains a body. */
  error: string | null;
  startedAt: string;
  finishedAt: string;
  seconds: number;
  perSender: Record<string, SenderCounts>;
  totals: SenderCounts;
}

export interface SyncOptions {
  store: FinanceStoreApi;
  client: ConnectorClient & { pacing?: () => PacingStatus };
  /** Where to start when a sender has no cursor yet: YYYY-MM-DD (Asia/Dhaka), default 30 days ago. */
  since?: string;
  /** The Google account to search; found with list_accounts when not given. */
  accountId?: string | null;
  parsers?: readonly SenderParser[];
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  windowDays?: number;
  /** How many rate-limit back-offs to wait out before pausing the run (default 10). */
  maxRateLimitWaits?: number;
  onProgress?: (p: SyncProgress) => void;
}

function zero(): SenderCounts {
  return { messages: 0, queued: 0, warnings: 0, skippedSecurity: 0, skippedOther: 0, alreadySeen: 0 };
}

function add(into: SenderCounts, from: SenderCounts): void {
  for (const k of Object.keys(into) as (keyof SenderCounts)[]) into[k] += from[k];
}

/** Midnight in Asia/Dhaka of a YYYY-MM-DD, as a UTC instant. */
function dhakaMidnight(date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('since must be YYYY-MM-DD');
  return new Date(Date.parse(`${date}T00:00:00Z`) - 6 * 3_600_000).toISOString();
}

interface SearchResult {
  results: AlertMessage[];
  nextPageToken: string | null;
}

async function resolveAccount(client: ConnectorClient): Promise<string> {
  const { accounts } = await client.call<{ accounts: { id: string; provider: string }[] }>('list_accounts', {});
  const google = accounts.filter((a) => a.provider === 'google');
  if (google.length !== 1) {
    throw new ConnectorError('failed', `connector-mcp has ${google.length} Google accounts; set connector.accountId in finance.config.json`);
  }
  return google[0].id;
}

export async function syncAlerts(options: SyncOptions): Promise<SyncReport> {
  const { store, client } = options;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const parsers = options.parsers ?? SENDER_PARSERS;
  const windowMs = (options.windowDays ?? DEFAULT_WINDOW_DAYS) * DAY_MS;
  // Google's quota was measured to trip even at 4 calls a minute; wait out several back-offs before pausing.
  const maxWaits = options.maxRateLimitWaits ?? 10;
  const started = now();
  const perSender: Record<string, SenderCounts> = {};
  const report = (status: SyncReport['status'], error: string | null): SyncReport => {
    const totals = zero();
    for (const c of Object.values(perSender)) add(totals, c);
    const finished = now();
    return {
      status,
      error,
      startedAt: new Date(started).toISOString(),
      finishedAt: new Date(finished).toISOString(),
      seconds: Math.round((finished - started) / 1000),
      perSender,
      totals,
    };
  };

  const read = await store.readAll();
  const known = new Set<string>(entitiesOf<ReviewItem>(read.state, 'reviewItem').map((i) => i.id));
  const bookedRefs = new Set(
    entitiesOf<{ sourceRef: string | null }>(read.state, 'transaction')
      .map((t) => t.sourceRef)
      .filter((r): r is string => Boolean(r)),
  );
  const cursors = new Map(entitiesOf<SyncCursor>(read.state, 'syncCursor').map((c) => [c.id, c]));
  const defaultStart = options.since
    ? dhakaMidnight(options.since)
    : new Date(started - DEFAULT_SINCE_DAYS * DAY_MS).toISOString();

  let waits = 0;
  let accountId = options.accountId ?? null;

  try {
    if (!accountId) accountId = await resolveAccount(client);
    for (const parser of parsers) {
      const counts = (perSender[parser.id] = zero());
      const cursor = cursors.get(cursorId(parser.id));
      let from = cursor ? cursor.syncedThrough : defaultStart;
      const end = new Date(now()).toISOString();
      while (from < end) {
        const to = new Date(Math.min(Date.parse(from) + windowMs, Date.parse(end))).toISOString();
        const progress = (waitingMs: number | null = null) =>
          options.onProgress?.({ senderId: parser.id, label: parser.label, windowFrom: from, windowTo: to, counts: { ...counts }, pacing: client.pacing?.() ?? null, waitingMs });
        progress();

        // Read the whole window; a rate limit restarts the window after the back-off.
        let messages: AlertMessage[];
        for (;;) {
          try {
            messages = [];
            let pageToken: string | null = null;
            do {
              const page: SearchResult = await client.call<SearchResult>('search_mail', {
                accountId,
                sender: parser.searchSender,
                ...(parser.searchSubject ? { subject: parser.searchSubject } : {}),
                dateFrom: from,
                dateTo: to,
                maxResults: PAGE_SIZE,
                ...(pageToken ? { pageToken } : {}),
              });
              messages.push(...page.results);
              pageToken = page.nextPageToken;
            } while (pageToken);
            break;
          } catch (err) {
            if (err instanceof ConnectorError && err.kind === 'rate-limited' && waits < maxWaits) {
              waits += 1;
              const wait = err.details.retryAfterMs ?? 30_000;
              progress(wait);
              await sleep(wait);
              continue;
            }
            throw err;
          }
        }

        const windowCounts = zero();
        const events: NewEvent[] = [];
        const queuedAt = new Date(now()).toISOString();
        // Oldest first, so the queue reads in time order.
        for (const message of [...messages].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1))) {
          if (!parser.matches(message.from)) continue;
          windowCounts.messages += 1;
          if (genericSkip(message.subject)) {
            windowCounts.skippedSecurity += 1;
            continue;
          }
          const own = parser.skipSubject(message.subject);
          if (own) {
            windowCounts.skippedOther += 1;
            continue;
          }
          const result = parser.parse(message);
          if (isSkip(result)) {
            windowCounts.skippedOther += 1;
            continue;
          }
          if (!result.transactions.length) {
            const item = warningItem(
              message.id,
              parser.id,
              parser.institution,
              result.warnings.length ? result.warnings : [`${parser.label}: nothing could be read from message ${message.id}`],
              queuedAt,
            );
            if (known.has(item.id)) windowCounts.alreadySeen += 1;
            else {
              known.add(item.id);
              events.push({ entity: 'reviewItem', op: 'put', payload: item as unknown as EventPayload });
              windowCounts.warnings += 1;
            }
            continue;
          }
          for (const row of result.transactions) {
            const item = itemFromRow(row, message.id, parser.id, result.warnings, queuedAt);
            if (known.has(item.id) || bookedRefs.has(row.sourceRef)) {
              windowCounts.alreadySeen += 1;
              continue;
            }
            known.add(item.id);
            events.push({ entity: 'reviewItem', op: 'put', payload: item as unknown as EventPayload });
            windowCounts.queued += 1;
          }
        }
        const next: SyncCursor = { id: cursorId(parser.id), kind: 'alerts', senderId: parser.id, syncedThrough: to, updatedAt: new Date(now()).toISOString() };
        events.push({ entity: 'syncCursor', op: 'put', payload: next as unknown as EventPayload });
        await store.append(events);
        add(counts, windowCounts);
        from = to;
      }
      options.onProgress?.({ senderId: parser.id, label: parser.label, windowFrom: from, windowTo: from, counts: { ...counts }, pacing: client.pacing?.() ?? null, waitingMs: null });
    }
  } catch (err) {
    if (err instanceof ConnectorError) {
      return report(err.kind === 'rate-limited' ? 'paused' : 'failed', err.message);
    }
    return report('failed', err instanceof Error ? err.message : 'the sync stopped');
  }
  return report('done', null);
}

/** The last time any sender's mail was read, from the cursors. */
export function lastAlertSync(cursors: readonly SyncCursor[]): string | null {
  const times = cursors.filter((c) => c.kind === 'alerts').map((c) => c.updatedAt);
  return times.length ? times.sort().at(-1)! : null;
}
