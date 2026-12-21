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
import { itemFromRow, mergeCardPayment, reviewItemId, warningItem, type ReviewItem } from './review.js';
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
  /** Already queued, booked or skipped. */
  alreadySeen: number;
  /** Skipped rows, and rows whose transaction was deleted, brought back to the queue (period fetch only). */
  restored: number;
  /** Card payment confirmations and account debit alerts of the same payment, merged into one row. */
  merged: number;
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
  /** Period fetch only: windows finished so far, of `windowsTotal`. */
  windowsDone?: number;
  windowsTotal?: number;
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
  return { messages: 0, queued: 0, warnings: 0, skippedSecurity: 0, skippedOther: 0, alreadySeen: 0, restored: 0, merged: 0 };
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

interface WaitBudget {
  used: number;
  max: number;
}

/** Reads one window of one sender, every page; a rate limit restarts the window after the back-off. */
async function readWindow(
  client: ConnectorClient,
  parser: SenderParser,
  accountId: string,
  from: string,
  to: string,
  waits: WaitBudget,
  sleep: (ms: number) => Promise<void>,
  progress: (waitingMs?: number | null) => void,
): Promise<AlertMessage[]> {
  for (;;) {
    try {
      const messages: AlertMessage[] = [];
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
      // Oldest first, so the queue reads in time order.
      return messages.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : 1));
    } catch (err) {
      if (err instanceof ConnectorError && err.kind === 'rate-limited' && waits.used < waits.max) {
        waits.used += 1;
        const wait = err.details.retryAfterMs ?? 30_000;
        progress(wait);
        await sleep(wait);
        continue;
      }
      throw err;
    }
  }
}

type Classified =
  | { kind: 'not-mine' }
  | { kind: 'security' }
  | { kind: 'other' }
  | { kind: 'warning'; item: ReviewItem }
  | { kind: 'rows'; items: ReviewItem[] };

/** What one message gives: nothing (skipped on the subject or by the parser), a warning, or review rows. */
function classify(parser: SenderParser, message: AlertMessage, queuedAt: string): Classified {
  if (!parser.matches(message.from)) return { kind: 'not-mine' };
  if (genericSkip(message.subject)) return { kind: 'security' };
  if (parser.skipSubject(message.subject)) return { kind: 'other' };
  const result = parser.parse(message);
  if (isSkip(result)) return { kind: 'other' };
  if (!result.transactions.length) {
    const warnings = result.warnings.length ? result.warnings : [`${parser.label}: nothing could be read from message ${message.id}`];
    return { kind: 'warning', item: warningItem(message.id, parser.id, parser.institution, warnings, queuedAt) };
  }
  return { kind: 'rows', items: result.transactions.map((row) => itemFromRow(row, message.id, parser.id, result.warnings, queuedAt)) };
}

/** Review item ids of messages merged into another row: never queued again. */
function mergedIds(items: Iterable<ReviewItem>): Set<string> {
  const out = new Set<string>();
  for (const i of items) for (const ref of i.otherRefs ?? []) out.add(reviewItemId(ref));
  return out;
}

/**
 * Queues a new row, merging a card payment reported by two senders into one
 * row. Updates `items` and `merged` in place and returns the events to write
 * and how the row was counted.
 */
function queueRow(item: ReviewItem, items: Map<string, ReviewItem>, merged: Set<string>): { events: NewEvent[]; counted: 'queued' | 'merged' | 'alreadySeen' } {
  const outcome = mergeCardPayment(item, items.values());
  const putItem = (i: ReviewItem): NewEvent => ({ entity: 'reviewItem', op: 'put', payload: i as unknown as EventPayload });
  if (outcome.kind === 'already') {
    items.set(outcome.update.id, outcome.update);
    merged.add(item.id);
    return { events: [putItem(outcome.update)], counted: 'alreadySeen' };
  }
  if (outcome.kind === 'merged') {
    const events: NewEvent[] = [];
    if (outcome.remove) {
      items.delete(outcome.remove);
      events.push({ entity: 'reviewItem', op: 'delete', payload: { id: outcome.remove } });
    }
    items.set(outcome.keep.id, outcome.keep);
    for (const ref of outcome.keep.otherRefs ?? []) merged.add(reviewItemId(ref));
    events.push(putItem(outcome.keep));
    return { events, counted: 'merged' };
  }
  items.set(item.id, item);
  return { events: [putItem(item)], counted: 'queued' };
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
  const items = new Map(entitiesOf<ReviewItem>(read.state, 'reviewItem').map((i) => [i.id, i]));
  const merged = mergedIds(items.values());
  const known = new Set<string>(items.keys());
  const bookedRefs = new Set(
    entitiesOf<{ sourceRef: string | null }>(read.state, 'transaction')
      .map((t) => t.sourceRef)
      .filter((r): r is string => Boolean(r)),
  );
  const cursors = new Map(entitiesOf<SyncCursor>(read.state, 'syncCursor').map((c) => [c.id, c]));
  const defaultStart = options.since
    ? dhakaMidnight(options.since)
    : new Date(started - DEFAULT_SINCE_DAYS * DAY_MS).toISOString();

  const waits = { used: 0, max: maxWaits };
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

        const messages = await readWindow(client, parser, accountId, from, to, waits, sleep, progress);
        const windowCounts = zero();
        const events: NewEvent[] = [];
        const queuedAt = new Date(now()).toISOString();
        for (const message of messages) {
          const c = classify(parser, message, queuedAt);
          if (c.kind === 'not-mine') continue;
          windowCounts.messages += 1;
          if (c.kind === 'security') windowCounts.skippedSecurity += 1;
          else if (c.kind === 'other') windowCounts.skippedOther += 1;
          else if (c.kind === 'warning') {
            if (known.has(c.item.id)) windowCounts.alreadySeen += 1;
            else {
              known.add(c.item.id);
              events.push({ entity: 'reviewItem', op: 'put', payload: c.item as unknown as EventPayload });
              windowCounts.warnings += 1;
            }
          } else {
            for (const item of c.items) {
              if (known.has(item.id) || merged.has(item.id) || bookedRefs.has(item.sourceRef)) {
                windowCounts.alreadySeen += 1;
                continue;
              }
              known.add(item.id);
              const q = queueRow(item, items, merged);
              events.push(...q.events);
              windowCounts[q.counted] += 1;
            }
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

// ---------------------------------------------------------------------------
// Fetch a period
// ---------------------------------------------------------------------------

/** The earliest From the page offers, unless Kuntal types an earlier one. */
export const EARLIEST_FETCH_FROM = '2025-12-01';

export interface PeriodPlan {
  from: string;
  to: string;
  senders: number;
  /** 7-day windows per sender. */
  windowsPerSender: number;
  windows: number;
  /** At least one search_mail call per window; more when a window holds over 40 messages. */
  calls: number;
  /** A rough time at the pacing, in seconds. */
  seconds: number;
}

function checkRange(from: string, to: string): void {
  const date = /^\d{4}-\d{2}-\d{2}$/;
  if (!date.test(from) || !date.test(to) || Number.isNaN(Date.parse(`${from}T00:00:00Z`)) || Number.isNaN(Date.parse(`${to}T00:00:00Z`))) {
    throw new Error('from and to must be dates, YYYY-MM-DD');
  }
  if (from > to) throw new Error('from must not be after to');
}

/** The instants a period fetch reads: midnight of From to midnight after To, Asia/Dhaka. */
function rangeInstants(from: string, to: string): { start: number; end: number } {
  return { start: Date.parse(dhakaMidnight(from)), end: Date.parse(dhakaMidnight(to)) + DAY_MS };
}

/** How many windows a period fetch reads and a rough time, before it starts. */
export function planPeriodFetch(from: string, to: string, senders: number, callsPerMinute = 20, windowDays = DEFAULT_WINDOW_DAYS): PeriodPlan {
  checkRange(from, to);
  const { start, end } = rangeInstants(from, to);
  const windowsPerSender = Math.max(1, Math.ceil((end - start) / (windowDays * DAY_MS)));
  const windows = windowsPerSender * senders;
  return { from, to, senders, windowsPerSender, windows, calls: windows, seconds: Math.ceil((windows * 60) / Math.max(1, callsPerMinute)) };
}

export interface PeriodFetchOptions extends Omit<SyncOptions, 'since'> {
  /** First day, YYYY-MM-DD in Asia/Dhaka, inclusive. */
  from: string;
  /** Last day, inclusive. */
  to: string;
  /** Parser ids to read; all senders when empty or not given. */
  senders?: readonly string[];
  /** Also bring back rows that were skipped, and rows whose transaction was deleted. */
  includeSkipped?: boolean;
  /** Checked between windows: true stops the run after the current window, keeping what it read. */
  shouldStop?: () => boolean;
}

export interface PeriodFetchReport extends Omit<SyncReport, 'status'> {
  status: 'done' | 'paused' | 'failed' | 'cancelled';
  from: string;
  to: string;
  windows: { done: number; total: number };
}

interface TxRef {
  id: string;
  sourceRef: string | null;
  source: string;
}

/**
 * Reads one period of Gmail for every sender (or the senders named),
 * regardless of the cursors, which it never moves. A message already queued,
 * booked or skipped counts as "already have" and is not queued again; with
 * `includeSkipped`, a skipped row, or an accepted row whose transactions were
 * all deleted, goes back to the queue (once: after that it is pending).
 * Each window is one append, so a cancel or a stop keeps every finished
 * window and a rerun adds no duplicate.
 */
export async function fetchPeriod(options: PeriodFetchOptions): Promise<PeriodFetchReport> {
  const { store, client } = options;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const all = options.parsers ?? SENDER_PARSERS;
  const wanted = options.senders?.length ? new Set(options.senders) : null;
  if (wanted) for (const id of wanted) if (!all.some((p) => p.id === id)) throw new Error(`unknown sender "${id}"`);
  const parsers = wanted ? all.filter((p) => wanted.has(p.id)) : all;
  checkRange(options.from, options.to);
  const windowMs = (options.windowDays ?? DEFAULT_WINDOW_DAYS) * DAY_MS;
  let total = 0;
  const waits: WaitBudget = { used: 0, max: options.maxRateLimitWaits ?? 10 };
  const started = now();
  const perSender: Record<string, SenderCounts> = {};
  let done = 0;
  const report = (status: PeriodFetchReport['status'], error: string | null): PeriodFetchReport => {
    const totals = zero();
    for (const c of Object.values(perSender)) add(totals, c);
    const finished = now();
    return {
      status,
      error,
      from: options.from,
      to: options.to,
      windows: { done, total },
      startedAt: new Date(started).toISOString(),
      finishedAt: new Date(finished).toISOString(),
      seconds: Math.round((finished - started) / 1000),
      perSender,
      totals,
    };
  };

  const read = await store.readAll();
  const items = new Map(entitiesOf<ReviewItem>(read.state, 'reviewItem').map((i) => [i.id, i]));
  const merged = mergedIds(items.values());
  const liveTx = entitiesOf<TxRef>(read.state, 'transaction');
  const liveIds = new Set(liveTx.map((t) => t.id));
  const bookedRefs = new Set(liveTx.map((t) => t.sourceRef).filter((r): r is string => Boolean(r)));
  const stillBooked = (item: ReviewItem) =>
    item.transactionIds.some((id) => liveIds.has(id)) || bookedRefs.has(item.sourceRef) || liveTx.some((t) => t.sourceRef?.startsWith(`${item.sourceRef}#`));

  const { start, end: rangeEnd } = rangeInstants(options.from, options.to);
  const end = Math.min(rangeEnd, now());
  total = end > start ? parsers.length * Math.ceil((end - start) / windowMs) : 0;
  let accountId = options.accountId ?? null;
  try {
    if (!accountId) accountId = await resolveAccount(client);
    for (const parser of parsers) {
      const counts = (perSender[parser.id] = zero());
      for (let t = start; t < end; t += windowMs) {
        if (options.shouldStop?.()) return report('cancelled', null);
        const from = new Date(t).toISOString();
        const to = new Date(Math.min(t + windowMs, end)).toISOString();
        const progress = (waitingMs: number | null = null) =>
          options.onProgress?.({
            senderId: parser.id,
            label: parser.label,
            windowFrom: from,
            windowTo: to,
            counts: { ...counts },
            pacing: client.pacing?.() ?? null,
            waitingMs,
            windowsDone: done,
            windowsTotal: total,
          });
        progress();
        const messages = await readWindow(client, parser, accountId, from, to, waits, sleep, progress);
        const windowCounts = zero();
        const events: NewEvent[] = [];
        const queuedAt = new Date(now()).toISOString();
        const keep = (item: ReviewItem) => {
          items.set(item.id, item);
          events.push({ entity: 'reviewItem', op: 'put', payload: item as unknown as EventPayload });
        };
        const consider = (item: ReviewItem, isWarning: boolean) => {
          const held = items.get(item.id);
          if (!held) {
            if (!isWarning && (bookedRefs.has(item.sourceRef) || merged.has(item.id))) windowCounts.alreadySeen += 1;
            else if (isWarning) {
              keep(item);
              windowCounts.warnings += 1;
            } else {
              const q = queueRow(item, items, merged);
              events.push(...q.events);
              windowCounts[q.counted] += 1;
            }
            return;
          }
          if (options.includeSkipped && held.status === 'skipped') {
            keep({ ...held, status: held.parsed ? 'pending' : 'warning', decidedAt: null });
            windowCounts.restored += 1;
          } else if (options.includeSkipped && held.status === 'accepted' && !stillBooked(held)) {
            keep({ ...held, status: 'pending', decidedAt: null, transactionIds: [] });
            windowCounts.restored += 1;
          } else windowCounts.alreadySeen += 1;
        };
        for (const message of messages) {
          const c = classify(parser, message, queuedAt);
          if (c.kind === 'not-mine') continue;
          windowCounts.messages += 1;
          if (c.kind === 'security') windowCounts.skippedSecurity += 1;
          else if (c.kind === 'other') windowCounts.skippedOther += 1;
          else if (c.kind === 'warning') consider(c.item, true);
          else for (const item of c.items) consider(item, false);
        }
        if (events.length) await store.append(events);
        add(counts, windowCounts);
        done += 1;
      }
      options.onProgress?.({
        senderId: parser.id,
        label: parser.label,
        windowFrom: new Date(end).toISOString(),
        windowTo: new Date(end).toISOString(),
        counts: { ...counts },
        pacing: client.pacing?.() ?? null,
        waitingMs: null,
        windowsDone: done,
        windowsTotal: total,
      });
    }
  } catch (err) {
    if (err instanceof ConnectorError) return report(err.kind === 'rate-limited' ? 'paused' : 'failed', err.message);
    return report('failed', err instanceof Error ? err.message : 'the fetch stopped');
  }
  return report('done', null);
}
