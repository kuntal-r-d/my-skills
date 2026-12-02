import { afterEach, describe, expect, it } from 'vitest';
import { computeDailyBuySignal, isValidLongPlan } from '../packages/ingest/src/buy-signal.js';
import { pickBestOhlcvCandidate } from '../packages/ingest/src/ohlcv-pick.js';
import { watchlistEntryTrigger } from '../packages/ingest/src/briefing.js';
import { applyBarStaleness } from '../packages/dashboard/src/setups.js';
import {
  DSEConfig,
  circuitLimitFraction,
  getCommissionRate,
  DEFAULT_COMMISSION_RATE,
} from '../packages/core/src/dse-config.js';
import { isAdvisoryMode } from '../packages/core/src/advisory.js';

function strat(status: 'actionable' | 'watch', direction: 'buy' | 'sell', score: number, entry: number, stop: number, tp: number) {
  return { score, key_metrics: { trade_plan: { status, direction, entry, stop_loss: stop, take_profit_1: tp } } };
}
const bars = (n: number, last = '2026-11-25', close = 10) =>
  Array.from({ length: n }, (_, i) => {
    const d = new Date(Date.parse(last) - (n - 1 - i) * 86_400_000).toISOString().slice(0, 10);
    return { date: d, close };
  });

describe('OHLCV source pick', () => {
  const row = (date: string) => ({ date, open: 1, high: 1, low: 1, close: 1, volume: 1 });
  it('prefers the source with the most recent bar over a longer but lagging history', () => {
    const dse = { source: 'dse', rows: ['2026-11-23', '2026-11-24', '2026-11-25'].map(row) };
    const sa = { source: 'stockanalysis', rows: ['2026-11-19', '2026-11-20', '2026-11-22', '2026-11-23', '2026-11-24'].map(row) };
    expect(pickBestOhlcvCandidate([sa, dse], 3)?.source).toBe('dse');
  });
  it('still requires enough bars first, then falls back to bar count, then registry order', () => {
    const fresh = { source: 'dse', rows: ['2026-11-25'].map(row) };
    const enough = { source: 'yahoo', rows: ['2026-11-23', '2026-11-24'].map(row) };
    expect(pickBestOhlcvCandidate([fresh, enough], 2)?.source).toBe('yahoo');
    const a = { source: 'dse', rows: ['2026-11-24', '2026-11-25'].map(row) };
    const b = { source: 'yahoo', rows: ['2026-11-23', '2026-11-24', '2026-11-25'].map(row) };
    expect(pickBestOhlcvCandidate([a, b], 2)?.source).toBe('yahoo');
    expect(pickBestOhlcvCandidate([a, { ...a, source: 'stockanalysis' }], 2)?.source).toBe('dse');
    expect(pickBestOhlcvCandidate([], 2)).toBeNull();
  });
});

describe('long plan geometry', () => {
  it('accepts stop < entry < target buys only', () => {
    expect(isValidLongPlan({ direction: 'buy', entry: 10, stop_loss: 9, take_profit_1: 12 })).toBe(true);
    expect(isValidLongPlan({ direction: 'buy', entry: 10, stop_loss: 11, take_profit_1: 12 })).toBe(false);
    expect(isValidLongPlan({ direction: 'buy', entry: 10, stop_loss: 9, take_profit_1: 9.5 })).toBe(false);
    expect(isValidLongPlan({ direction: 'sell', entry: 11.9, stop_loss: 12.27, take_profit_1: 11.15 })).toBe(false);
  });

  it('never surfaces a sell-direction failure-test plan as buy watch levels (SOUTHEASTB case)', () => {
    const sig = computeDailyBuySignal(
      { as_of: '2026-11-26', momentum_trading: { strategies: {
        failure_test_reversal: strat('actionable', 'sell', 0.8, 11.9, 12.27, 11.15),
        darvas_box: strat('watch', 'buy', 0.6, 12.4, 11.6, 13.9),
      } } },
      bars(20, '2026-11-25', 11.9),
    );
    expect(sig.verdict).toBe('WATCH');
    expect(sig.entry).toBe(12.4);
    expect(sig.stop!).toBeLessThan(sig.entry!);
    expect(sig.target!).toBeGreaterThan(sig.entry!);
    expect(sig.rationale).toContain('Darvas');
  });

  it('gives no levels when no long plan is valid, and does not count an inverted actionable buy', () => {
    const sig = computeDailyBuySignal(
      { as_of: '2026-11-26', momentum_trading: { strategies: {
        failure_test_reversal: strat('actionable', 'sell', 0.8, 11.9, 12.27, 11.15),
        livermore_pivot: strat('actionable', 'buy', 0.9, 10, 10.5, 12),
      } } },
      bars(20),
    );
    expect(sig.actionableCount).toBe(0);
    expect(sig.verdict).not.toBe('BUY');
    expect(sig.entry).toBeNull();
    expect(sig.stop).toBeNull();
  });
});

describe('stale / suspended names', () => {
  it('turns a would-be BUY into a no-signal AVOID when the last bar is > 14 days old', () => {
    const payload = { as_of: '2026-11-26', momentum_trading: { strategies: {
      livermore_pivot: strat('actionable', 'buy', 0.9, 10, 9, 12),
      minervini_sepa: strat('actionable', 'buy', 0.8, 10, 9.2, 12),
    } } };
    expect(computeDailyBuySignal(payload, bars(20, '2026-11-25')).verdict).toBe('BUY');
    const stale = computeDailyBuySignal(payload, bars(20, '2026-07-16'));
    expect(stale.verdict).toBe('AVOID');
    expect(stale.stale).toBe(true);
    expect(stale.entry).toBeNull();
    expect(stale.lastBarDate).toBe('2026-07-16');
  });

  it('overrides persisted signals on the setups surface from the last trade date', () => {
    const buy = { asOf: '2026-11-26', verdict: 'BUY' as const, confidence: 0.7, entry: 10, stop: 9, target: 12, primaryStrategy: 'x', actionableCount: 2, rsi: 50, pctVs10ma: 1, rationale: 'r' };
    expect(applyBarStaleness(buy, '2026-11-25', '2026-11-26').barStale).toBe(false);
    const r = applyBarStaleness(buy, '2026-07-16', '2026-11-26');
    expect(r.barStale).toBe(true);
    expect(r.signal?.verdict).toBe('AVOID');
    expect(r.signal?.entry).toBeNull();
  });
});

describe('watchlist near-entry trigger', () => {
  const base = { asOf: '2026-11-26', confidence: 0.6, primaryStrategy: 'x', actionableCount: 1, rsi: 50, pctVs10ma: 0, rationale: '' };
  it('uses only valid strategy triggers, never AVOID or stale names', () => {
    expect(watchlistEntryTrigger({ ...base, verdict: 'WATCH', entry: 12.4, stop: 11.6, target: 13.9 })?.entry).toBe(12.4);
    expect(watchlistEntryTrigger({ ...base, verdict: 'AVOID', entry: 12.4, stop: 11.6, target: 13.9 })).toBeNull();
    expect(watchlistEntryTrigger({ ...base, verdict: 'WATCH', entry: 11.9, stop: 12.27, target: 11.15 })).toBeNull();
    expect(watchlistEntryTrigger({ ...base, verdict: 'BUY', entry: 10, stop: 9, target: 12, stale: true })).toBeNull();
    expect(watchlistEntryTrigger(null)).toBeNull();
  });
});

describe('DSE trading rules', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });
  it('uses market lot 1 and the tiered circuit breaker', () => {
    expect(DSEConfig.DSE_METRICS.min_lot_size).toBe(1);
    expect(circuitLimitFraction(200)).toBe(0.1);
    expect(circuitLimitFraction(200.1)).toBe(0.0875);
    expect(circuitLimitFraction(500)).toBe(0.0875);
    expect(circuitLimitFraction(1000)).toBe(0.075);
    expect(circuitLimitFraction(2000)).toBe(0.0625);
    expect(circuitLimitFraction(5000)).toBe(0.05);
    expect(circuitLimitFraction(5001)).toBe(0.0375);
  });
  it('flags circuit hits with the tier for the price', () => {
    const hi = DSEConfig.adaptAnalysis({ price_change_pct: 0.0875, price: 400 }) as { warnings?: string[] };
    expect(hi.warnings).toContain('At upper circuit limit');
    const none = DSEConfig.adaptAnalysis({ price_change_pct: 0.0875, price: 100 }) as { warnings?: string[] };
    expect(none.warnings).toBeUndefined();
  });
  it('reads commission from env with a 0.40% default', () => {
    delete process.env.STOCK_BUDDY_COMMISSION_RATE;
    expect(getCommissionRate()).toBe(DEFAULT_COMMISSION_RATE);
    expect(DSEConfig.DSE_METRICS.commission).toBe(0.004);
    process.env.STOCK_BUDDY_COMMISSION_RATE = '0.0035';
    expect(getCommissionRate()).toBe(0.0035);
    process.env.STOCK_BUDDY_COMMISSION_RATE = '0.3';
    expect(getCommissionRate()).toBeCloseTo(0.003);
    process.env.STOCK_BUDDY_COMMISSION_RATE = 'junk';
    expect(getCommissionRate()).toBe(DEFAULT_COMMISSION_RATE);
  });
  it('defaults to personal-agent mode; STOCK_BUDDY_ADVISORY_MODE=0/educational opts out for shared use', () => {
    delete process.env.STOCK_BUDDY_ADVISORY_MODE;
    expect(isAdvisoryMode()).toBe(true);
    process.env.STOCK_BUDDY_ADVISORY_MODE = '1';
    expect(isAdvisoryMode()).toBe(true);
    process.env.STOCK_BUDDY_ADVISORY_MODE = 'educational';
    expect(isAdvisoryMode()).toBe(false);
    process.env.STOCK_BUDDY_ADVISORY_MODE = '0';
    expect(isAdvisoryMode()).toBe(false);
  });
});

describe('setups plan validity', async () => {
  const { hasActionableBuyPlan } = await import('../packages/dashboard/src/setups.js');
  it('an actionable buy plan with inverted or missing levels is not an actionable setup plan', () => {
    const mk = (plan: Record<string, unknown>) => ({ stale: false, score: 0.9, plan, buy_signal: null });
    expect(hasActionableBuyPlan(mk({ status: 'actionable', direction: 'buy', entry: 100, stop_loss: 95, take_profit_1: 115 }))).toBe(true);
    expect(hasActionableBuyPlan(mk({ status: 'actionable', direction: 'buy', entry: 100, stop_loss: 105, take_profit_1: 90 }))).toBe(false);
    expect(hasActionableBuyPlan(mk({ status: 'actionable', direction: 'buy' }))).toBe(false);
  });
});

describe('suspended names listed with flat zero-volume bars (GIB case)', () => {
  const payload = { as_of: '2026-11-26', momentum_trading: { strategies: {
    livermore_pivot: strat('actionable', 'buy', 0.9, 10, 9, 12),
    minervini_sepa: strat('actionable', 'buy', 0.8, 10, 9.2, 12),
  } } };
  it('is stale when recent bars exist but none traded', () => {
    const flat = bars(20, '2026-11-25', 1.7).map((b) => ({ ...b, volume: 0 }));
    const sig = computeDailyBuySignal(payload, flat);
    expect(sig.verdict).toBe('AVOID');
    expect(sig.stale).toBe(true);
  });
  it('uses the last traded bar, so a one-day record-date halt is not stale', () => {
    const b = bars(20, '2026-11-25', 10).map((x) => ({ ...x, volume: 1000 }));
    b[b.length - 1]!.volume = 0;
    const sig = computeDailyBuySignal(payload, b);
    expect(sig.stale).toBe(false);
    expect(sig.verdict).toBe('BUY');
  });
});

describe('setups plan sanitizer', async () => {
  const { sanitizeSetupPlan } = await import('../packages/dashboard/src/setups.js');
  it('downgrades degenerate or inverted long plans and leaves valid/sell plans alone', () => {
    const flat = sanitizeSetupPlan({ direction: 'buy', status: 'actionable', entry: 1.7, stop_loss: 1.7, take_profit_1: 1.7 });
    expect(flat.status).toBe('watch');
    expect(flat.invalid_levels).toBe(true);
    const ok = { direction: 'buy', status: 'actionable', entry: 10, stop_loss: 9, take_profit_1: 12 };
    expect(sanitizeSetupPlan(ok)).toBe(ok);
    const sell = { direction: 'sell', status: 'actionable', entry: 11.9, stop_loss: 12.27, take_profit_1: 11.15 };
    expect(sanitizeSetupPlan(sell)).toBe(sell);
  });
});
