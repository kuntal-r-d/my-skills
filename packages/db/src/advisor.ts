/**
 * Advisor calls: the agent's direct calls to Kuntal (BUY / ADD / TRIM / SELL / HOLD / REVIEW),
 * what he actually did about them, and a scorecard of followed vs ignored calls.
 *
 * Money rules baked in:
 *  - A stop hit never produces an automatic sell: it creates a REVIEW call ("review together").
 *  - Execution is auto-matched by diffing the live book position against the position recorded
 *    when the call was made (baseQty / baseAvgCost).
 */
import { and, asc, desc, eq, gt, gte, inArray, sql } from 'drizzle-orm';
import type { Db } from './client.js';
import {
  advisorCalls,
  closedTrades,
  ohlcvDaily,
  portfolioAccounts,
  portfolioPositions,
  tickers,
} from './schema.js';

export const CALL_ACTIONS = ['BUY', 'ADD', 'TRIM', 'SELL', 'HOLD', 'REVIEW'] as const;
export type CallAction = (typeof CALL_ACTIONS)[number];
export const CALL_STATUSES = ['open', 'acted', 'ignored', 'expired'] as const;
export type CallStatus = (typeof CALL_STATUSES)[number];

const BUY_SIDE = new Set<string>(['BUY', 'ADD']);
const SELL_SIDE = new Set<string>(['TRIM', 'SELL']);
const STALE_BAR_DAYS = 14;
const DEFAULT_EXPIRY_DAYS = 7;

const round2 = (x: number) => Math.round(x * 100) / 100;

/** Today's date in Dhaka (the user's market day), YYYY-MM-DD. */
export function dhakaToday(now: Date = new Date()): string {
  return now.toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' });
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
}

export interface AdvisorCallInput {
  /** Ticker symbol, exact (no fuzzy matching). */
  ticker: string;
  action: string;
  /** 'IDLC' (investment book) or 'BRAC' (trading book). Falls back to `book`, then 'IDLC'. */
  account?: string;
  book?: 'investment' | 'trading';
  date?: string;
  /** Limit / reference price. Defaults to the ticker's last close. */
  price?: number | null;
  qty?: number | null;
  stop?: number | null;
  target?: number | null;
  reason?: string | null;
  strategy?: string | null;
  source?: string | null;
  expires?: string | null;
  note?: string | null;
}

export class AdvisorCallError extends Error {}

function numOrNull(x: unknown): number | null {
  if (x === null || x === undefined || x === '') return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}

/** Validate and normalise one raw call. Throws AdvisorCallError with a user-facing message. */
export function normalizeCallInput(raw: AdvisorCallInput, today = dhakaToday()) {
  const symbol = String(raw?.ticker ?? '').trim().toUpperCase();
  if (!symbol) throw new AdvisorCallError('ticker is required');
  const action = String(raw?.action ?? '').trim().toUpperCase();
  if (!(CALL_ACTIONS as readonly string[]).includes(action)) {
    throw new AdvisorCallError(`action must be one of ${CALL_ACTIONS.join(', ')}`);
  }
  const brokerRaw = String(raw.account ?? '').trim().toUpperCase();
  let broker: 'IDLC' | 'BRAC';
  if (brokerRaw === 'IDLC' || brokerRaw === 'BRAC') broker = brokerRaw;
  else if (!brokerRaw && raw.book) broker = raw.book === 'trading' ? 'BRAC' : 'IDLC';
  else if (!brokerRaw) broker = 'IDLC';
  else throw new AdvisorCallError(`account must be IDLC or BRAC (got ${brokerRaw})`);
  const date = raw.date ? String(raw.date).slice(0, 10) : today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new AdvisorCallError('date must be YYYY-MM-DD');
  const price = numOrNull(raw.price);
  const qty = numOrNull(raw.qty);
  const stop = numOrNull(raw.stop);
  const target = numOrNull(raw.target);
  if (price !== null && price <= 0) throw new AdvisorCallError('price must be > 0');
  if (qty !== null && qty <= 0) throw new AdvisorCallError('qty must be > 0');
  if (BUY_SIDE.has(action) && price !== null && stop !== null && !(stop < price)) {
    throw new AdvisorCallError('stop must be below price for BUY/ADD');
  }
  if (BUY_SIDE.has(action) && price !== null && target !== null && !(target > price)) {
    throw new AdvisorCallError('target must be above price for BUY/ADD');
  }
  return {
    symbol,
    action: action as CallAction,
    broker,
    date,
    price,
    qty,
    stop,
    target,
    reason: raw.reason ? String(raw.reason) : null,
    strategy: raw.strategy ? String(raw.strategy) : null,
    source: raw.source ? String(raw.source) : null,
    expires: raw.expires ? String(raw.expires).slice(0, 10) : addDays(date, DEFAULT_EXPIRY_DAYS),
    note: raw.note ? String(raw.note) : null,
  };
}

async function exactTicker(db: Db, symbol: string) {
  const rows = await db.select().from(tickers).where(eq(tickers.symbol, symbol)).limit(1);
  return rows[0] ?? null;
}

async function accountByBroker(db: Db, broker: string) {
  const rows = await db.select().from(portfolioAccounts).where(eq(portfolioAccounts.brokerLabel, broker)).limit(1);
  if (rows[0]) return rows[0];
  const wanted = broker === 'BRAC' ? 'trading' : 'investment';
  const byBook = await db.select().from(portfolioAccounts).where(eq(portfolioAccounts.book, wanted)).limit(1);
  if (byBook[0]) return byBook[0];
  const any = await db.select().from(portfolioAccounts).limit(1);
  return any[0] ?? null;
}

async function lastClose(db: Db, tickerId: number) {
  const [b] = await db
    .select({ close: ohlcvDaily.close })
    .from(ohlcvDaily)
    .where(and(eq(ohlcvDaily.tickerId, tickerId), gt(ohlcvDaily.volume, 0)))
    .orderBy(desc(ohlcvDaily.tradeDate))
    .limit(1);
  return b ? Number(b.close) : null;
}

async function bookPosition(db: Db, accountId: number, tickerId: number, purpose: string) {
  const [p] = await db
    .select()
    .from(portfolioPositions)
    .where(
      and(
        eq(portfolioPositions.accountId, accountId),
        eq(portfolioPositions.tickerId, tickerId),
        eq(portfolioPositions.purpose, purpose),
      ),
    )
    .limit(1);
  return p ?? null;
}

/** Create a batch of calls. Each item succeeds or fails on its own; one bad call never blocks the rest. */
export async function createAdvisorCalls(db: Db, inputs: AdvisorCallInput[], today = dhakaToday()) {
  const created: (typeof advisorCalls.$inferSelect & { symbol: string })[] = [];
  const errors: { index: number; ticker: string | null; error: string }[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const raw = inputs[i]!;
    try {
      const c = normalizeCallInput(raw, today);
      const t = await exactTicker(db, c.symbol);
      if (!t) throw new AdvisorCallError(`unknown ticker ${c.symbol}`);
      const account = await accountByBroker(db, c.broker);
      if (!account) throw new AdvisorCallError('no portfolio account configured');
      const book = account.book === 'trading' ? 'trading' : 'investment';
      const price = c.price ?? (await lastClose(db, t.id));
      const pos = await bookPosition(db, account.id, t.id, book);
      const [row] = await db
        .insert(advisorCalls)
        .values({
          callDate: c.date,
          accountId: account.id,
          broker: account.brokerLabel ?? c.broker,
          book,
          tickerId: t.id,
          action: c.action,
          price,
          qty: c.qty,
          stop: c.stop,
          target: c.target,
          reason: c.reason,
          strategy: c.strategy,
          source: c.source,
          status: 'open',
          expiresDate: c.expires,
          baseQty: pos?.qty ?? 0,
          baseAvgCost: pos?.avgCost ?? null,
          note: c.note,
        })
        .returning();
      created.push({ ...row!, symbol: c.symbol });
    } catch (err) {
      errors.push({
        index: i,
        ticker: raw?.ticker ? String(raw.ticker).toUpperCase() : null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { created, errors };
}

export async function listAdvisorCalls(
  db: Db,
  opts: { status?: string; date?: string; broker?: string; symbol?: string; since?: string; limit?: number } = {},
) {
  const conds = [];
  if (opts.status) conds.push(inArray(advisorCalls.status, opts.status.split(',').map((s) => s.trim())));
  if (opts.date) conds.push(eq(advisorCalls.callDate, opts.date));
  if (opts.since) conds.push(gte(advisorCalls.callDate, opts.since));
  if (opts.broker) conds.push(eq(advisorCalls.broker, opts.broker.toUpperCase()));
  if (opts.symbol) conds.push(eq(tickers.symbol, opts.symbol.toUpperCase()));
  const rows = await db
    .select({ call: advisorCalls, symbol: tickers.symbol })
    .from(advisorCalls)
    .innerJoin(tickers, eq(advisorCalls.tickerId, tickers.id))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(advisorCalls.callDate), desc(advisorCalls.id))
    .limit(opts.limit ?? 200);
  return rows.map((r) => ({ ...r.call, symbol: r.symbol }));
}

/** Manual update: mark acted / ignored / expired, or record execution details. */
export async function updateAdvisorCall(
  db: Db,
  id: number,
  patch: {
    status?: string;
    executedPrice?: number | null;
    executedQty?: number | null;
    executedDate?: string | null;
    note?: string | null;
  },
  today = dhakaToday(),
) {
  const set: Record<string, unknown> = { updatedAt: new Date() };
  if (patch.status !== undefined) {
    if (!(CALL_STATUSES as readonly string[]).includes(patch.status)) {
      throw new AdvisorCallError(`status must be one of ${CALL_STATUSES.join(', ')}`);
    }
    set.status = patch.status;
    if (patch.status === 'acted' && patch.executedDate === undefined) set.executedDate = today;
    set.matchedBy = 'manual';
  }
  if (patch.executedPrice !== undefined) set.executedPrice = patch.executedPrice;
  if (patch.executedQty !== undefined) set.executedQty = patch.executedQty;
  if (patch.executedDate !== undefined) set.executedDate = patch.executedDate;
  if (patch.note !== undefined) set.note = patch.note;
  if (patch.status === undefined && (patch.executedPrice != null || patch.executedQty != null)) {
    set.status = 'acted';
    set.matchedBy = 'manual';
    if (patch.executedDate === undefined) set.executedDate = today;
  }
  const [row] = await db.update(advisorCalls).set(set).where(eq(advisorCalls.id, id)).returning();
  return row ?? null;
}

/**
 * Pure: how a position change maps onto a call. BUY/ADD claim added shares (price derived from the
 * change in average cost); TRIM/SELL claim removed shares.
 */
export function matchDelta(
  call: { action: string; baseQty: number | null; baseAvgCost: number | null; qty: number | null },
  cur: { qty: number; avgCost: number | null },
  remaining: number,
): { qty: number; price: number | null } | null {
  if (call.baseQty === null || call.baseQty === undefined) return null;
  if (BUY_SIDE.has(call.action)) {
    const delta = cur.qty - call.baseQty;
    if (!(delta > 0)) return null;
    const claim = Math.min(delta, remaining, call.qty ?? Infinity);
    if (!(claim > 0)) return null;
    let price: number | null = null;
    if (cur.avgCost != null) {
      price =
        call.baseQty > 0 && call.baseAvgCost != null
          ? (cur.qty * cur.avgCost - call.baseQty * call.baseAvgCost) / delta
          : cur.avgCost;
      price = price > 0 ? round2(price) : null;
    }
    return { qty: claim, price };
  }
  if (SELL_SIDE.has(call.action)) {
    const delta = call.baseQty - cur.qty;
    if (!(delta > 0)) return null;
    const claim = Math.min(delta, remaining, call.qty ?? Infinity);
    return claim > 0 ? { qty: claim, price: null } : null;
  }
  return null;
}

/**
 * Match open BUY/ADD/TRIM/SELL calls against the live positions. Call after ingest/import and
 * after any manual position edit. Returns the calls that were marked acted.
 */
export async function matchAdvisorCalls(db: Db, today = dhakaToday()) {
  const open = await db
    .select()
    .from(advisorCalls)
    .where(eq(advisorCalls.status, 'open'))
    .orderBy(asc(advisorCalls.createdAt), asc(advisorCalls.id));
  const consumed = new Map<string, number>();
  const matched: number[] = [];
  for (const call of open) {
    if (!BUY_SIDE.has(call.action) && !SELL_SIDE.has(call.action)) continue;
    const pos = await bookPosition(db, call.accountId, call.tickerId, call.book);
    const cur = { qty: pos?.qty ?? 0, avgCost: pos?.avgCost ?? null };
    const dir = BUY_SIDE.has(call.action) ? 'buy' : 'sell';
    const key = `${call.accountId}:${call.tickerId}:${call.book}:${dir}`;
    const baseQty = call.baseQty ?? 0;
    const totalDelta = dir === 'buy' ? cur.qty - baseQty : baseQty - cur.qty;
    const remaining = totalDelta - (consumed.get(key) ?? 0);
    if (!(remaining > 0)) continue;
    const m = matchDelta(call, cur, remaining);
    if (!m) continue;
    let price = m.price;
    if (dir === 'sell') {
      const sells = await db
        .select()
        .from(closedTrades)
        .where(
          and(
            eq(closedTrades.accountId, call.accountId),
            eq(closedTrades.tickerId, call.tickerId),
            gte(closedTrades.exitDate, call.callDate),
          ),
        )
        .orderBy(desc(closedTrades.id))
        .limit(1);
      if (sells[0]) price = sells[0].salePrice;
    }
    consumed.set(key, (consumed.get(key) ?? 0) + m.qty);
    await db
      .update(advisorCalls)
      .set({
        status: 'acted',
        executedQty: m.qty,
        executedPrice: price,
        executedDate: today,
        matchedBy: 'auto',
        updatedAt: new Date(),
      })
      .where(eq(advisorCalls.id, call.id));
    matched.push(call.id);
  }
  return matched;
}

interface Bar {
  high: number;
  low: number;
  close: number;
}

/**
 * Pure: the return (%) of following a call from its price. BUY/ADD honour the call's own stop
 * (checked first) and target; TRIM/SELL are scored as the loss avoided (positive = selling helped);
 * HOLD is the holding return; REVIEW is not scored.
 */
export function followReturnPct(
  call: { action: string; price: number | null; stop: number | null; target: number | null },
  bars: Bar[],
): number | null {
  const price = call.price;
  if (!price || price <= 0 || !bars.length) return null;
  const last = bars[bars.length - 1]!.close;
  if (BUY_SIDE.has(call.action)) {
    for (const b of bars) {
      if (call.stop != null && b.low <= call.stop) return round2(((call.stop - price) / price) * 100);
      if (call.target != null && b.high >= call.target) return round2(((call.target - price) / price) * 100);
    }
    return round2(((last - price) / price) * 100);
  }
  if (SELL_SIDE.has(call.action)) return round2(((price - last) / price) * 100);
  if (call.action === 'HOLD') return round2(((last - price) / price) * 100);
  return null;
}

/** Re-score every recent scorable call against bars after its call date; expire stale open calls. */
export async function evaluateAdvisorCalls(db: Db, today = dhakaToday()) {
  const expired = await db
    .update(advisorCalls)
    .set({ status: 'expired', updatedAt: new Date() })
    .where(and(eq(advisorCalls.status, 'open'), sql`${advisorCalls.expiresDate} < ${today}`))
    .returning({ id: advisorCalls.id });

  const since = addDays(today, -180);
  const calls = await db.select().from(advisorCalls).where(gte(advisorCalls.callDate, since));
  let scored = 0;
  for (const c of calls) {
    if (c.action === 'REVIEW') continue;
    const bars = await db
      .select({ high: ohlcvDaily.high, low: ohlcvDaily.low, close: ohlcvDaily.close, tradeDate: ohlcvDaily.tradeDate })
      .from(ohlcvDaily)
      .where(
        and(eq(ohlcvDaily.tickerId, c.tickerId), gt(ohlcvDaily.tradeDate, c.callDate), gt(ohlcvDaily.volume, 0)),
      )
      .orderBy(asc(ohlcvDaily.tradeDate));
    const ret = followReturnPct(c, bars.map((b) => ({ high: Number(b.high), low: Number(b.low), close: Number(b.close) })));
    if (ret === null) continue;
    const lastBar = bars[bars.length - 1]!;
    await db
      .update(advisorCalls)
      .set({
        followReturnPct: ret,
        evalClose: Number(lastBar.close),
        evalDate: String(lastBar.tradeDate).slice(0, 10),
      })
      .where(eq(advisorCalls.id, c.id));
    scored += 1;
  }
  return { expired: expired.length, scored };
}

/**
 * A stop hit is never an auto-sell. For every held position whose latest traded bar touched its
 * saved stop, open one REVIEW call ("review with Kuntal") unless one is already open.
 */
export async function createStopHitReviews(db: Db, today = dhakaToday()) {
  const held = await db
    .select({ pos: portfolioPositions, symbol: tickers.symbol, broker: portfolioAccounts.brokerLabel })
    .from(portfolioPositions)
    .innerJoin(tickers, eq(portfolioPositions.tickerId, tickers.id))
    .innerJoin(portfolioAccounts, eq(portfolioPositions.accountId, portfolioAccounts.id));
  const created: string[] = [];
  for (const h of held) {
    const stop = h.pos.stopLevel;
    if (stop == null || !(stop > 0) || !(h.pos.qty > 0)) continue;
    const [bar] = await db
      .select()
      .from(ohlcvDaily)
      .where(and(eq(ohlcvDaily.tickerId, h.pos.tickerId), gt(ohlcvDaily.volume, 0)))
      .orderBy(desc(ohlcvDaily.tradeDate))
      .limit(1);
    if (!bar) continue;
    const barDate = String(bar.tradeDate).slice(0, 10);
    const age = Math.floor((Date.parse(today) - Date.parse(barDate)) / 86_400_000);
    if (age > STALE_BAR_DAYS) continue; // suspended / non-trading: no stop can be honoured
    if (!(Number(bar.low) <= stop)) continue;
    const existing = await db
      .select({ id: advisorCalls.id })
      .from(advisorCalls)
      .where(
        and(
          eq(advisorCalls.tickerId, h.pos.tickerId),
          eq(advisorCalls.book, h.pos.purpose),
          eq(advisorCalls.action, 'REVIEW'),
          eq(advisorCalls.source, 'system:stop-hit'),
          eq(advisorCalls.status, 'open'),
        ),
      )
      .limit(1);
    if (existing.length) continue;
    const close = Number(bar.close);
    const closedBelow = close <= stop;
    await db.insert(advisorCalls).values({
      callDate: barDate,
      accountId: h.pos.accountId,
      broker: h.broker,
      book: h.pos.purpose,
      tickerId: h.pos.tickerId,
      action: 'REVIEW',
      price: close,
      qty: h.pos.qty,
      stop,
      target: h.pos.targetLevel,
      reason: `Stop hit on ${barDate}: low ${Number(bar.low)} touched saved stop ${stop} (close ${close}${closedBelow ? ', closed below it' : ', closed back above it'}). Review with Kuntal before any sale - nothing is sold automatically.`,
      source: 'system:stop-hit',
      status: 'open',
      expiresDate: addDays(today, 3),
      baseQty: h.pos.qty,
      baseAvgCost: h.pos.avgCost,
    });
    created.push(h.symbol);
  }
  return created;
}

type CallRow = typeof advisorCalls.$inferSelect;
const avg = (xs: number[]) => (xs.length ? round2(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
const winRate = (xs: number[]) => (xs.length ? Math.round((xs.filter((x) => x > 0).length / xs.length) * 1000) / 10 : null);

/** Realised-to-date return (%) of what Kuntal actually did on an acted call, marked at evalClose. */
function actualReturnPct(c: CallRow): number | null {
  if (c.evalClose == null) return null;
  const px = c.executedPrice ?? c.price;
  if (!px || px <= 0) return null;
  if (BUY_SIDE.has(c.action)) return round2(((c.evalClose - px) / px) * 100);
  if (SELL_SIDE.has(c.action)) return round2(((px - c.evalClose) / px) * 100);
  if (c.action === 'HOLD') return round2(((c.evalClose - px) / px) * 100);
  return null;
}

/**
 * Pure scorecard. Percentages are per call, equal-weighted.
 *  if_all_followed : every scored call followed as given (stop/target honoured on BUY/ADD).
 *  what_you_did    : acted calls at your execution price; ignored/expired calls count as 0 (no action taken).
 *  followed vs ignored : average outcome of each group *if the call had been followed*.
 */
export function computeScorecard(rows: CallRow[]) {
  const counts = { open: 0, acted: 0, ignored: 0, expired: 0 } as Record<string, number>;
  for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;
  const scored = rows.filter((r) => r.action !== 'REVIEW' && r.followReturnPct != null);
  const followed = scored.filter((r) => r.status === 'acted');
  const notFollowed = scored.filter((r) => r.status === 'ignored' || r.status === 'expired');
  const decided = counts.acted! + counts.ignored! + counts.expired!;
  const followedRet = followed.map((r) => r.followReturnPct!);
  const notFollowedRet = notFollowed.map((r) => r.followReturnPct!);
  const allRet = scored.map((r) => r.followReturnPct!);
  const actual = scored
    .filter((r) => r.status !== 'open')
    .map((r) => (r.status === 'acted' ? (actualReturnPct(r) ?? r.followReturnPct!) : 0));
  const allDecidedFollow = scored.filter((r) => r.status !== 'open').map((r) => r.followReturnPct!);
  const group = (key: (r: CallRow) => string) => {
    const out: Record<string, { calls: number; followed: number; ignored: number; avg_follow_return_pct: number | null }> = {};
    for (const r of rows) {
      const k = key(r);
      const o = (out[k] ??= { calls: 0, followed: 0, ignored: 0, avg_follow_return_pct: null });
      o.calls += 1;
      if (r.status === 'acted') o.followed += 1;
      if (r.status === 'ignored' || r.status === 'expired') o.ignored += 1;
    }
    for (const k of Object.keys(out)) {
      out[k]!.avg_follow_return_pct = avg(scored.filter((r) => key(r) === k).map((r) => r.followReturnPct!));
    }
    return out;
  };
  return {
    total_calls: rows.length,
    scored_calls: scored.length,
    by_status: counts,
    follow_rate_pct: decided ? Math.round((counts.acted! / decided) * 1000) / 10 : null,
    if_all_followed: { n: scored.length, avg_return_pct: avg(allRet), win_rate_pct: winRate(allRet), sum_return_pct: round2(allRet.reduce((a, b) => a + b, 0)) },
    what_you_did: {
      n: actual.length,
      avg_return_pct: avg(actual),
      sum_return_pct: round2(actual.reduce((a, b) => a + b, 0)),
      compared_with_following_all_decided_pct: avg(allDecidedFollow),
    },
    followed: { n: followed.length, avg_return_pct: avg(followedRet), win_rate_pct: winRate(followedRet) },
    ignored: { n: notFollowed.length, avg_return_pct: avg(notFollowedRet), win_rate_pct: winRate(notFollowedRet) },
    edge_followed_minus_ignored_pct:
      followedRet.length && notFollowedRet.length ? round2(avg(followedRet)! - avg(notFollowedRet)!) : null,
    by_action: group((r) => r.action),
    by_book: group((r) => r.broker ?? r.book),
    method:
      'Per-call % returns, equal-weighted, marked to the last close after the call date. BUY/ADD stop or target hit before then is honoured (stop checked first). TRIM/SELL are scored as loss avoided. REVIEW calls are not scored. Ignored/expired calls count as 0 in what_you_did.',
  };
}

export async function advisorScorecard(db: Db, opts: { since?: string; broker?: string } = {}) {
  const rows = await listAdvisorCalls(db, { since: opts.since, broker: opts.broker, limit: 5000 });
  const sc = computeScorecard(rows);
  return { ...sc, recent: rows.slice(0, 20).map((r) => ({
    id: r.id, date: r.callDate, broker: r.broker, ticker: r.symbol, action: r.action, price: r.price,
    status: r.status, follow_return_pct: r.followReturnPct, executed_price: r.executedPrice, executed_qty: r.executedQty,
  })) };
}
