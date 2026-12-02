import { describe, expect, it } from 'vitest';
import { screen as failureTestScreen } from '../packages/skills/src/failure-test-reversal/screen.js';
import {
  buildTradePlan,
  detectFailureTest,
  findSrLevels,
} from '../packages/skills/src/failure-test-reversal/detect.js';
import { MomentumStrategiesCoordinator } from '../packages/agents/src/momentum-strategies-coordinator.js';

interface Bar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

function bar(i: number, open: number, high: number, low: number, close: number): Bar {
  return {
    date: `2025-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
    open,
    high,
    low,
    close,
    volume: 1_000_000,
  };
}

/** Range oscillating 100..118 forming resistance ~120 (highs), then a false break above it. */
function bearishFailureTestSeries(): Bar[] {
  const bars: Bar[] = [];
  for (let i = 0; i < 90; i++) {
    const c = 109 + 9 * Math.sin(i / 4);
    bars.push(bar(i, c - 1, c + 2, c - 2, c));
  }
  // ramp back toward the highs
  for (let i = 90; i < 96; i++) {
    const c = 112 + (i - 90) * 1.2;
    bars.push(bar(i, c - 1, c + 1.5, c - 1.5, c));
  }
  // trigger bar: pierce resistance (~120) intrabar, close back below it
  bars.push(bar(96, 119, 124.5, 116.5, 117.5));
  return bars;
}

/** Mirror image: support ~98 holding, then a false break below it. */
function bullishFailureTestSeries(): Bar[] {
  const bars: Bar[] = [];
  for (let i = 0; i < 90; i++) {
    const c = 109 - 9 * Math.sin(i / 4);
    bars.push(bar(i, c + 1, c + 2, c - 2, c));
  }
  for (let i = 90; i < 96; i++) {
    const c = 106 - (i - 90) * 1.2;
    bars.push(bar(i, c + 1, c + 1.5, c - 1.5, c));
  }
  bars.push(bar(96, 99, 101.5, 94.5, 100.5));
  return bars;
}

function payload(bars: Bar[], extras: Record<string, unknown> = {}) {
  return { ticker: 'TEST', as_of: '2026-06-30', mode: 'momentum', ohlcv: bars, ...extras };
}

describe('failure-test-reversal detect helpers', () => {
  it('finds clustered swing levels', () => {
    const bars = bearishFailureTestSeries();
    const h = bars.map((b) => b.high);
    const l = bars.map((b) => b.low);
    const c = bars.map((b) => b.close);
    const levels = findSrLevels(h, l, c);
    expect(levels.length).toBeGreaterThan(0);
    const resistance = levels.find((lv) => lv.kind === 'resistance');
    expect(resistance).toBeDefined();
    expect(resistance!.touches).toBeGreaterThanOrEqual(2);
  });

  it('detects a bearish failure test and builds a sell plan', () => {
    const bars = bearishFailureTestSeries();
    const h = bars.map((b) => b.high);
    const l = bars.map((b) => b.low);
    const c = bars.map((b) => b.close);
    const levels = findSrLevels(h, l, c);
    const signal = detectFailureTest(h, l, c, levels);
    expect(signal).not.toBeNull();
    expect(signal!.direction).toBe('short');
    expect(signal!.extreme).toBeGreaterThan(signal!.level.price);

    const plan = buildTradePlan(signal!, levels, 2);
    expect(plan).not.toBeNull();
    expect(plan!.direction).toBe('sell');
    expect(plan!.stop_loss).toBeGreaterThan(plan!.entry);
    expect(plan!.take_profit_1).toBeLessThan(plan!.entry);
    expect(plan!.take_profit_1).toBeCloseTo(plan!.entry - 2 * plan!.risk_per_share, 1);
    expect(plan!.quantity).toBeNull();
    expect(plan!.notes.join(' ')).toContain('short selling');
  });

  it('detects a bullish failure test and builds a buy plan', () => {
    const bars = bullishFailureTestSeries();
    const h = bars.map((b) => b.high);
    const l = bars.map((b) => b.low);
    const c = bars.map((b) => b.close);
    const levels = findSrLevels(h, l, c);
    const signal = detectFailureTest(h, l, c, levels);
    expect(signal).not.toBeNull();
    expect(signal!.direction).toBe('long');

    const plan = buildTradePlan(signal!, levels, 2, { equity: 500000, risk_pct_per_trade: 1, max_position_pct: 20 });
    expect(plan).not.toBeNull();
    expect(plan!.direction).toBe('buy');
    expect(plan!.stop_loss).toBeLessThan(plan!.entry);
    expect(plan!.take_profit_1).toBeGreaterThan(plan!.entry);
    expect(plan!.quantity).toBeGreaterThan(0);
    expect(plan!.risk_amount).toBeLessThanOrEqual(500000 * 0.01 + plan!.risk_per_share);
    expect(plan!.position_value).toBeLessThanOrEqual(500000 * 0.2 + plan!.entry);
  });
});

describe('failure-test-reversal screen', () => {
  it('errors on insufficient bars', () => {
    const result = failureTestScreen(payload(bearishFailureTestSeries().slice(0, 30)));
    expect(result.error).toBeDefined();
  });

  it('produces a 10-criterion four-pillar checklist with a trade plan', () => {
    const result = failureTestScreen(payload(bearishFailureTestSeries()));
    expect(result.error).toBeUndefined();
    expect(result.skill).toBe('failure-test-reversal');
    expect(result.rating).toBeDefined();
    expect((result.criteria as unknown[]).length).toBe(10);

    const km = result.key_metrics as Record<string, unknown>;
    expect(km.signal).toBe('sell');
    const plan = km.trade_plan as Record<string, unknown>;
    expect(plan).toBeTruthy();
    expect(plan.entry).toBeDefined();
    expect(plan.stop_loss).toBeDefined();
    expect(plan.take_profit_1).toBeDefined();

    const cats = km.categories as Record<string, { total: number }>;
    expect(cats.level).toBeDefined();
    expect(cats.trigger).toBeDefined();
    expect(cats.confirmation).toBeDefined();
    expect(cats.risk).toBeDefined();
  });

  it('reports no_setup without a failure test', () => {
    const trending = Array.from({ length: 90 }, (_, i) => bar(i, 99 + i, 101 + i, 98 + i, 100 + i));
    const result = failureTestScreen(payload(trending));
    expect(result.error).toBeUndefined();
    const km = result.key_metrics as Record<string, unknown>;
    expect(km.signal).toBe('no_setup');
  });
});

describe('momentum strategies coordinator', () => {
  it('includes failure_test_reversal in strategies and buckets', async () => {
    const coord = new MomentumStrategiesCoordinator();
    const result = await coord.analyze(payload(bearishFailureTestSeries()) as never);
    const strategies = result.strategies as Record<string, Record<string, unknown>>;
    expect(strategies.failure_test_reversal).toBeDefined();
    expect(strategies.failure_test_reversal.error).toBeUndefined();
    expect(strategies.failure_test_reversal.skill).toBe('failure-test-reversal');
    const summary = result.summary as Record<string, unknown>;
    const buckets = summary.buckets as Record<string, unknown>;
    expect(buckets.failure_test_reversal).toBeDefined();
  });
});
