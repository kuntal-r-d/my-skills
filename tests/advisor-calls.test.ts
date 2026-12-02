import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { closeDb, createDb } from '../packages/db/src/client.js';
import {
  closedTrades,
  ohlcvDaily,
  portfolioAccounts,
  portfolioPositions,
  tickers,
  advisorCalls,
} from '../packages/db/src/schema.js';
import {
  AdvisorCallError,
  computeScorecard,
  createAdvisorCalls,
  createStopHitReviews,
  evaluateAdvisorCalls,
  followReturnPct,
  listAdvisorCalls,
  matchAdvisorCalls,
  matchDelta,
  normalizeCallInput,
  updateAdvisorCall,
  advisorScorecard,
} from '../packages/db/src/advisor.js';
import { deployableCashBdt, getAccountForPurpose, setAccount } from '../packages/db/src/repos.js';
import { computeSizing } from '../packages/skills/src/risk-manager/risk-core.js';
import { buildSizedPlan } from '../packages/skills/src/momentum-shared/trade-plan.js';

const dir = mkdtempSync(join(tmpdir(), 'sb-advisor-'));
const db = createDb(join(dir, 'test.sqlite'));
migrate(db, { migrationsFolder: resolve(__dirname, '../packages/db/drizzle') });
afterAll(async () => {
  await closeDb(db);
  rmSync(dir, { recursive: true, force: true });
});

const TODAY = '2026-12-03';
let idlc = 0;
let brac = 0;
const t: Record<string, number> = {};

function bars(tickerId: number, rows: [string, number, number, number, number, number][]) {
  for (const [d, o, h, l, c, v] of rows) {
    db.insert(ohlcvDaily).values({ tickerId, tradeDate: d, open: o, high: h, low: l, close: c, volume: v }).run();
  }
}

beforeEach(() => {
  for (const tbl of [advisorCalls, closedTrades, portfolioPositions, ohlcvDaily, portfolioAccounts, tickers]) {
    db.delete(tbl).run();
  }
  idlc = db.insert(portfolioAccounts).values({ label: 'IDLC', brokerLabel: 'IDLC', book: 'investment', capitalBdt: 435740, purchasingPowerBdt: 2649 }).returning().get().id;
  brac = db.insert(portfolioAccounts).values({ label: 'BRAC', brokerLabel: 'BRAC', book: 'trading', capitalBdt: 100000, purchasingPowerBdt: 100000 }).returning().get().id;
  for (const s of ['AAA', 'BBB', 'GIB']) t[s] = db.insert(tickers).values({ symbol: s }).returning().get().id;
  bars(t.AAA!, [
    ['2026-12-01', 100, 102, 99, 100, 1000],
    ['2026-12-02', 100, 104, 99, 103, 1000],
  ]);
  bars(t.BBB!, [['2026-12-02', 50, 51, 49, 50, 500]]);
  // GIB: suspended - flat zero-volume bars, last real trade long ago
  bars(t.GIB!, [
    ['2025-11-05', 1.7, 1.7, 1.7, 1.7, 100],
    ['2026-12-02', 1.7, 1.7, 1.7, 1.7, 0],
  ]);
  db.insert(portfolioPositions).values({ accountId: idlc, tickerId: t.AAA!, purpose: 'investment', qty: 10, avgCost: 90 }).run();
});

describe('normalizeCallInput', () => {
  it('normalises and defaults', () => {
    const c = normalizeCallInput({ ticker: ' aaa ', action: 'buy', price: 100, stop: 95, target: 110 }, TODAY);
    expect(c).toMatchObject({ symbol: 'AAA', action: 'BUY', broker: 'IDLC', date: TODAY, expires: '2026-12-10' });
    expect(normalizeCallInput({ ticker: 'AAA', action: 'ADD', account: 'brac' }, TODAY).broker).toBe('BRAC');
    expect(normalizeCallInput({ ticker: 'AAA', action: 'ADD', book: 'trading' }, TODAY).broker).toBe('BRAC');
  });
  it('rejects bad input', () => {
    expect(() => normalizeCallInput({ ticker: '', action: 'BUY' })).toThrow(AdvisorCallError);
    expect(() => normalizeCallInput({ ticker: 'AAA', action: 'YOLO' })).toThrow(/action must be/);
    expect(() => normalizeCallInput({ ticker: 'AAA', action: 'BUY', account: 'XYZ' })).toThrow(/IDLC or BRAC/);
    expect(() => normalizeCallInput({ ticker: 'AAA', action: 'BUY', price: 100, stop: 105 })).toThrow(/stop must be below/);
    expect(() => normalizeCallInput({ ticker: 'AAA', action: 'BUY', price: 100, target: 90 })).toThrow(/target must be above/);
    expect(() => normalizeCallInput({ ticker: 'AAA', action: 'BUY', qty: 0 })).toThrow(/qty/);
  });
});

describe('calls CRUD', () => {
  it('creates a batch, isolating bad items, with baseline position and last-close price', async () => {
    const r = await createAdvisorCalls(
      db,
      [
        { ticker: 'AAA', action: 'ADD', qty: 5, stop: 95, target: 115, reason: 'trend intact', source: 'digest' },
        { ticker: 'NOPE', action: 'BUY' },
        { ticker: 'BBB', action: 'BUY', account: 'BRAC', price: 50, qty: 100 },
      ],
      TODAY,
    );
    expect(r.created).toHaveLength(2);
    expect(r.errors).toEqual([{ index: 1, ticker: 'NOPE', error: 'unknown ticker NOPE' }]);
    const add = r.created[0]!;
    expect(add).toMatchObject({ broker: 'IDLC', book: 'investment', price: 103, baseQty: 10, baseAvgCost: 90, status: 'open', accountId: idlc });
    expect(r.created[1]).toMatchObject({ broker: 'BRAC', book: 'trading', accountId: brac, baseQty: 0 });
  });

  it('lists with filters and updates status', async () => {
    await createAdvisorCalls(db, [{ ticker: 'AAA', action: 'ADD', qty: 5 }, { ticker: 'BBB', action: 'BUY', account: 'BRAC' }], TODAY);
    expect(await listAdvisorCalls(db, { broker: 'BRAC' })).toHaveLength(1);
    expect(await listAdvisorCalls(db, { symbol: 'aaa' })).toHaveLength(1);
    expect(await listAdvisorCalls(db, { date: TODAY, status: 'open' })).toHaveLength(2);
    const [first] = await listAdvisorCalls(db, { symbol: 'AAA' });
    const ignored = await updateAdvisorCall(db, first!.id, { status: 'ignored', note: 'waiting for pullback' }, TODAY);
    expect(ignored).toMatchObject({ status: 'ignored', note: 'waiting for pullback', matchedBy: 'manual' });
    const acted = await updateAdvisorCall(db, first!.id, { status: 'acted', executedPrice: 104, executedQty: 5 }, TODAY);
    expect(acted).toMatchObject({ status: 'acted', executedPrice: 104, executedQty: 5, executedDate: TODAY });
    await expect(updateAdvisorCall(db, first!.id, { status: 'maybe' })).rejects.toThrow(AdvisorCallError);
    expect(await updateAdvisorCall(db, 9999, { status: 'ignored' })).toBeNull();
    expect(await listAdvisorCalls(db, { status: 'acted,ignored' })).toHaveLength(1);
  });

  it('recording an execution without a status marks the call acted', async () => {
    const { created } = await createAdvisorCalls(db, [{ ticker: 'AAA', action: 'ADD' }], TODAY);
    const row = await updateAdvisorCall(db, created[0]!.id, { executedPrice: 103, executedQty: 2 }, TODAY);
    expect(row?.status).toBe('acted');
  });
});

describe('auto-match to real position changes', () => {
  it('matchDelta derives the execution price from the change in average cost', () => {
    // 10 @ 90 -> 20 @ 95 means the 10 added shares cost 100 each
    const m = matchDelta({ action: 'ADD', baseQty: 10, baseAvgCost: 90, qty: null }, { qty: 20, avgCost: 95 }, 10);
    expect(m).toEqual({ qty: 10, price: 100 });
    expect(matchDelta({ action: 'BUY', baseQty: 0, baseAvgCost: null, qty: 4 }, { qty: 10, avgCost: 50 }, 10)).toEqual({ qty: 4, price: 50 });
    expect(matchDelta({ action: 'ADD', baseQty: 10, baseAvgCost: 90, qty: null }, { qty: 10, avgCost: 90 }, 0)).toBeNull();
    expect(matchDelta({ action: 'SELL', baseQty: 10, baseAvgCost: 90, qty: null }, { qty: 4, avgCost: 90 }, 6)).toEqual({ qty: 6, price: null });
    expect(matchDelta({ action: 'HOLD', baseQty: 10, baseAvgCost: 90, qty: null }, { qty: 5, avgCost: 90 }, 5)).toBeNull();
  });

  it('marks a BUY/ADD acted when shares increase, with auto execution details', async () => {
    const { created } = await createAdvisorCalls(db, [{ ticker: 'AAA', action: 'ADD', qty: 10 }], TODAY);
    expect(await matchAdvisorCalls(db, TODAY)).toEqual([]); // nothing changed yet
    db.update(portfolioPositions).set({ qty: 20, avgCost: 95 }).where(eq(portfolioPositions.tickerId, t.AAA!)).run();
    expect(await matchAdvisorCalls(db, TODAY)).toEqual([created[0]!.id]);
    const [row] = await listAdvisorCalls(db, { symbol: 'AAA' });
    expect(row).toMatchObject({ status: 'acted', executedQty: 10, executedPrice: 100, executedDate: TODAY, matchedBy: 'auto' });
  });

  it('matches a SELL to the closed-trade price and never double-claims one position change', async () => {
    const { created } = await createAdvisorCalls(db, [
      { ticker: 'AAA', action: 'SELL', qty: 10, date: '2026-12-01' },
      { ticker: 'AAA', action: 'TRIM', qty: 10, date: '2026-12-01' },
    ], TODAY);
    expect(created).toHaveLength(2);
    db.update(portfolioPositions).set({ qty: 0 }).where(eq(portfolioPositions.tickerId, t.AAA!)).run();
    db.insert(closedTrades).values({
      accountId: idlc, tickerId: t.AAA!, purpose: 'investment', entryDate: '2026-07-01', exitDate: '2026-12-03',
      entryQty: 10, exitQty: 10, buyPrice: 90, avgCostWithCommission: 90, salePrice: 104, avgSellAfterCommission: 104,
    }).run();
    const matched = await matchAdvisorCalls(db, TODAY);
    expect(matched).toHaveLength(1); // only 10 shares left the book - one call claims them
    const rows = await listAdvisorCalls(db, { symbol: 'AAA' });
    const acted = rows.find((r) => r.status === 'acted')!;
    expect(acted).toMatchObject({ executedQty: 10, executedPrice: 104, matchedBy: 'auto' });
    expect(rows.filter((r) => r.status === 'open')).toHaveLength(1);
  });

  it('does not match calls from the other book', async () => {
    await createAdvisorCalls(db, [{ ticker: 'AAA', action: 'BUY', account: 'BRAC', qty: 5 }], TODAY);
    db.update(portfolioPositions).set({ qty: 50 }).where(eq(portfolioPositions.tickerId, t.AAA!)).run(); // IDLC position grows
    expect(await matchAdvisorCalls(db, TODAY)).toEqual([]);
  });
});

describe('follow return, evaluation and expiry', () => {
  const bar = (high: number, low: number, close: number) => ({ high, low, close });
  it('scores BUY with stop-first, target and last close; SELL as avoided loss; REVIEW unscored', () => {
    const buy = { action: 'BUY', price: 100, stop: 95, target: 110 };
    expect(followReturnPct(buy, [bar(104, 99, 103)])).toBe(3);
    expect(followReturnPct(buy, [bar(112, 96, 111)])).toBe(10);
    expect(followReturnPct(buy, [bar(112, 94, 111)])).toBe(-5); // same-day stop + target: stop wins
    expect(followReturnPct({ action: 'SELL', price: 100, stop: null, target: null }, [bar(99, 89, 90)])).toBe(10);
    expect(followReturnPct({ action: 'HOLD', price: 100, stop: null, target: null }, [bar(99, 89, 90)])).toBe(-10);
    expect(followReturnPct({ action: 'REVIEW', price: 100, stop: null, target: null }, [bar(99, 89, 90)])).toBeNull();
    expect(followReturnPct(buy, [])).toBeNull();
  });

  it('evaluates open calls against later bars and expires old ones', async () => {
    await createAdvisorCalls(db, [
      { ticker: 'AAA', action: 'BUY', price: 100, stop: 95, target: 120, date: '2026-12-01' },
      { ticker: 'BBB', action: 'BUY', price: 50, date: '2026-11-20', expires: '2026-11-27' },
    ], '2026-12-01');
    const r = await evaluateAdvisorCalls(db, TODAY);
    expect(r.expired).toBe(1);
    const rows = await listAdvisorCalls(db, {});
    const aaa = rows.find((x) => x.symbol === 'AAA')!;
    expect(aaa).toMatchObject({ status: 'open', evalClose: 103, evalDate: '2026-12-02', followReturnPct: 3 });
    expect(rows.find((x) => x.symbol === 'BBB')!.status).toBe('expired');
  });
});

describe('stop hit => review, never an auto-sell', () => {
  it('opens one REVIEW call when the latest bar touched the saved stop, and not again', async () => {
    db.update(portfolioPositions).set({ stopLevel: 99.5 }).where(eq(portfolioPositions.tickerId, t.AAA!)).run(); // 12-02 low is 99
    const first = await createStopHitReviews(db, TODAY);
    expect(first).toEqual(['AAA']);
    expect(await createStopHitReviews(db, TODAY)).toEqual([]);
    const calls = await listAdvisorCalls(db, { symbol: 'AAA' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ action: 'REVIEW', status: 'open', source: 'system:stop-hit', broker: 'IDLC', qty: 10 });
    expect(calls[0]!.reason).toMatch(/Review with Kuntal/);
    expect(calls.some((c) => c.action === 'SELL')).toBe(false);
    // position untouched
    const pos = db.select().from(portfolioPositions).where(eq(portfolioPositions.tickerId, t.AAA!)).get();
    expect(pos?.qty).toBe(10);
  });

  it('does nothing when the stop was not touched, or for suspended names', async () => {
    db.update(portfolioPositions).set({ stopLevel: 90 }).where(eq(portfolioPositions.tickerId, t.AAA!)).run();
    db.insert(portfolioPositions).values({ accountId: idlc, tickerId: t.GIB!, purpose: 'investment', qty: 4000, avgCost: 5.16, stopLevel: 2 }).run();
    expect(await createStopHitReviews(db, TODAY)).toEqual([]);
  });
});

describe('scorecard', () => {
  const row = (o: Partial<typeof advisorCalls.$inferSelect>) =>
    ({ id: 1, action: 'BUY', status: 'open', broker: 'IDLC', book: 'investment', followReturnPct: null, executedPrice: null, evalClose: null, price: 100, ...o }) as typeof advisorCalls.$inferSelect;

  it('computes follow rate, followed vs ignored, and what-you-did vs if-all-followed', () => {
    const sc = computeScorecard([
      row({ id: 1, status: 'acted', followReturnPct: 10, executedPrice: 102, evalClose: 110, price: 100 }),
      row({ id: 2, status: 'acted', followReturnPct: -5, executedPrice: 100, evalClose: 95, price: 100 }),
      row({ id: 3, status: 'ignored', followReturnPct: 20 }),
      row({ id: 4, status: 'expired', followReturnPct: -10, broker: 'BRAC' }),
      row({ id: 5, status: 'open', followReturnPct: 4 }),
      row({ id: 6, action: 'REVIEW', status: 'open' }),
    ]);
    expect(sc.total_calls).toBe(6);
    expect(sc.by_status).toMatchObject({ acted: 2, ignored: 1, expired: 1, open: 2 });
    expect(sc.follow_rate_pct).toBe(50);
    expect(sc.followed).toMatchObject({ n: 2, avg_return_pct: 2.5, win_rate_pct: 50 });
    expect(sc.ignored).toMatchObject({ n: 2, avg_return_pct: 5, win_rate_pct: 50 });
    expect(sc.edge_followed_minus_ignored_pct).toBe(-2.5);
    expect(sc.if_all_followed).toMatchObject({ n: 5, avg_return_pct: 3.8 });
    // actual: (110-102)/102 = 7.84, (95-100)/100 = -5, ignored/expired = 0
    expect(sc.what_you_did.n).toBe(4);
    expect(sc.what_you_did.avg_return_pct).toBeCloseTo((7.84 - 5) / 4, 1);
    expect(sc.by_book.BRAC).toMatchObject({ calls: 1, ignored: 1 });
  });

  it('handles an empty log', async () => {
    const sc = await advisorScorecard(db);
    expect(sc).toMatchObject({ total_calls: 0, follow_rate_pct: null });
    expect(sc.if_all_followed.avg_return_pct).toBeNull();
  });
});

describe('separate books: accounts and deployable cash', () => {
  it('resolves each book to its own account', async () => {
    expect((await getAccountForPurpose(db, 'investment'))?.id).toBe(idlc);
    expect((await getAccountForPurpose(db, 'trading'))?.id).toBe(brac);
  });

  it('deployable cash = purchasing power - reserve, never negative; reserve defaults to 0', async () => {
    const a = (await getAccountForPurpose(db, 'investment'))!;
    expect(a.cashReserveBdt).toBe(0);
    expect(deployableCashBdt(a)).toBe(2649);
    await setAccount(db, idlc, { cashReserveBdt: 1000 });
    expect(deployableCashBdt((await getAccountForPurpose(db, 'investment'))!)).toBe(1649);
    await setAccount(db, idlc, { cashReserveBdt: 5000 });
    expect(deployableCashBdt((await getAccountForPurpose(db, 'investment'))!)).toBe(0);
    expect(deployableCashBdt({ purchasingPowerBdt: null, cashReserveBdt: null })).toBe(0);
  });

  it('buy sizing is capped by deployable cash (risk sizer and trade-plan sizer)', () => {
    const levels = { entry: 100, buy_zone_low: 99, buy_zone_high: 100, stop_loss: 95, target: 110, risk_reward: 2, trade_risk_pct: 5 };
    const flags: string[] = [];
    const uncapped = computeSizing(levels, 1_000_000, 1, 2, [], []);
    const capped = computeSizing(levels, 1_000_000, 1, 2, [], flags, 2649);
    expect(uncapped.suggested_shares).toBeGreaterThan(26);
    expect(capped.suggested_shares).toBe(26); // floor(2649 / (100 * 1.004))
    expect(flags).toContain('capped_by_deployable_cash');
    expect(computeSizing(levels, 1_000_000, 1, 2, [], [], 0).suggested_shares).toBe(0);

    const account = { equity: 435_740, risk_pct_per_trade: 1, max_position_pct: 20, deployable_cash_bdt: 2649 };
    const plan = buildSizedPlan({ strategy: 's', direction: 'buy', status: 'actionable', entry: 100, stopLoss: 95, takeProfit1: 110, account });
    expect(plan?.quantity).toBe(26);
    expect(plan?.sizing_capped_by).toBe('cash');
    const broke = buildSizedPlan({ strategy: 's', direction: 'buy', status: 'actionable', entry: 100, stopLoss: 95, takeProfit1: 110, account: { ...account, deployable_cash_bdt: 50 } });
    expect(broke?.quantity).toBe(0);
    expect(broke?.notes.join(' ')).toMatch(/Deployable cash is below/);
    const rich = buildSizedPlan({ strategy: 's', direction: 'buy', status: 'actionable', entry: 100, stopLoss: 95, takeProfit1: 110, account: { ...account, deployable_cash_bdt: 100_000 } });
    expect(rich?.sizing_capped_by).not.toBe('cash');
  });
});
