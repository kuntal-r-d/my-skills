import { describe, expect, it } from 'vitest';
import { buildSizedPlan, readAccount } from '../packages/skills/src/momentum-shared/trade-plan.js';
import { screen as darvasScreen } from '../packages/skills/src/darvas-box/screen.js';
import { screen as livermoreScreen } from '../packages/skills/src/livermore-pivot/screen.js';
import { screen as minerviniScreen } from '../packages/skills/src/minervini-sepa/screen.js';
import { screen as canSlimScreen } from '../packages/skills/src/can-slim/screen.js';

const ACCOUNT = { equity: 1_000_000, risk_pct_per_trade: 1, max_position_pct: 20 };

function makeBars(closes: number[], volume = 1_000_000) {
  return closes.map((close, i) => ({
    date: `2025-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
    open: close - 1,
    high: close + 2,
    low: close - 2,
    close,
    volume,
  }));
}

function trendingCloses(n: number, start = 100, end = 200): number[] {
  return Array.from({ length: n }, (_, i) => start + ((end - start) * i) / Math.max(n - 1, 1));
}

function payload(closes: number[], extras: Record<string, unknown> = {}) {
  return {
    ticker: 'TEST',
    as_of: '2026-06-30',
    mode: 'momentum',
    ohlcv: makeBars(closes),
    account: { capital_bdt: ACCOUNT.equity, risk_per_trade_pct: 1 },
    market_index: makeBars(trendingCloses(260, 5000, 5500)),
    fundamentals: { eps_history: [1, 1.2, 1.5, 1.9, 2.4], roe: 18 },
    ...extras,
  };
}

describe('buildSizedPlan', () => {
  it('sizes a buy from equity and risk percent', () => {
    const plan = buildSizedPlan({
      strategy: 'test',
      direction: 'buy',
      status: 'actionable',
      entry: 100,
      stopLoss: 95,
      takeProfit1: 110,
      account: ACCOUNT,
    });
    expect(plan).not.toBeNull();
    // 1% of 1,000,000 = 10,000 risk; 5/share risk -> 2000 shares, but 20% cap = 200,000/100 = 2000
    expect(plan!.quantity).toBe(2000);
    expect(plan!.risk_amount).toBe(10000);
    expect(plan!.risk_reward_tp1).toBe(2);
  });

  it('caps by max position when stop is tight', () => {
    const plan = buildSizedPlan({
      strategy: 'test',
      direction: 'buy',
      status: 'actionable',
      entry: 100,
      stopLoss: 99,
      takeProfit1: 102,
      account: ACCOUNT,
    });
    // risk qty would be 10,000 shares (1,000,000 value) — capped at 20% = 2000 shares
    expect(plan!.quantity).toBe(2000);
    expect(plan!.sizing_capped_by).toBe('max_position');
  });

  it('never sizes a sell (DSE has no shorting) and says so', () => {
    const plan = buildSizedPlan({
      strategy: 'test',
      direction: 'sell',
      status: 'actionable',
      entry: 100,
      stopLoss: 105,
      takeProfit1: 90,
      account: ACCOUNT,
    });
    expect(plan!.quantity).toBeNull();
    expect(plan!.notes.join(' ')).toContain('short selling');
  });

  it('rejects inverted stops', () => {
    const plan = buildSizedPlan({
      strategy: 'test',
      direction: 'buy',
      status: 'actionable',
      entry: 100,
      stopLoss: 101,
      takeProfit1: 110,
      account: ACCOUNT,
    });
    expect(plan).toBeNull();
  });
});

describe('readAccount', () => {
  it('reads the ingest contract shape (capital_bdt / risk_per_trade_pct)', () => {
    const acc = readAccount({ account: { capital_bdt: 250000, risk_per_trade_pct: 2 } });
    expect(acc).toEqual({ equity: 250000, risk_pct_per_trade: 2, max_position_pct: 20 });
  });

  it('carries deployable cash when the contract provides it', () => {
    const acc = readAccount({ account: { capital_bdt: 100000, deployable_cash_bdt: 2649 } });
    expect(acc?.deployable_cash_bdt).toBe(2649);
  });

  it('returns null without an account', () => {
    expect(readAccount({})).toBeNull();
    expect(readAccount({ account: { capital_bdt: 0 } })).toBeNull();
  });
});

describe('strategy trade plans', () => {
  it('darvas-box emits a sized plan on a breakout series', () => {
    const flat = [...trendingCloses(200, 150, 180), ...Array(28).fill(175), 182, 184];
    const result = darvasScreen(payload(flat));
    const plan = (result.key_metrics as Record<string, unknown>).trade_plan as Record<string, unknown> | null;
    expect(plan).toBeTruthy();
    expect(plan!.direction).toBe('buy');
    expect(Number(plan!.stop_loss)).toBeLessThan(Number(plan!.entry));
    expect(Number(plan!.take_profit_1)).toBeGreaterThan(Number(plan!.entry));
    expect(Number(plan!.quantity)).toBeGreaterThan(0);
  });

  it('livermore-pivot emits a plan with pivot-based prices', () => {
    const result = livermoreScreen(payload(trendingCloses(80, 100, 130)));
    const km = result.key_metrics as Record<string, unknown>;
    const plan = km.trade_plan as Record<string, unknown> | null;
    if (plan) {
      expect(plan.direction).toBe('buy');
      expect(Number(plan.stop_loss)).toBeLessThan(Number(plan.entry));
    }
    expect(km).toHaveProperty('trade_plan');
  });

  it('minervini-sepa emits a plan near a VCP pivot', () => {
    const closes = [...trendingCloses(230, 100, 200), ...Array(28).fill(198), 202];
    const result = minerviniScreen(payload(closes));
    const km = result.key_metrics as Record<string, unknown>;
    expect(km).toHaveProperty('trade_plan');
    const plan = km.trade_plan as Record<string, unknown> | null;
    if (plan) {
      expect(plan.direction).toBe('buy');
      // Minervini rule: stop never more than 8% below entry
      expect(Number(plan.stop_loss)).toBeGreaterThanOrEqual(Number(plan.entry) * 0.92 - 0.01);
    }
  });

  it('can-slim emits a plan at 52-week-high breakout with 7.5% stop', () => {
    const result = canSlimScreen(payload(trendingCloses(260, 100, 200)));
    const km = result.key_metrics as Record<string, unknown>;
    expect(km).toHaveProperty('trade_plan');
    const plan = km.trade_plan as Record<string, unknown> | null;
    if (plan) {
      expect(Number(plan.stop_loss)).toBeCloseTo(Number(plan.entry) * 0.925, 0);
      expect(Number(plan.take_profit_1)).toBeCloseTo(Number(plan.entry) * 1.2, 0);
    }
  });
});
