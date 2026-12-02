import { describe, expect, it } from 'vitest';
import {
  computePortfolioHeat,
  evaluateGates,
  HEAT_CAP,
  PROXY_POSITION_RISK,
} from '../packages/skills/src/risk-manager/risk-core.js';
import { buildSizedPlan } from '../packages/skills/src/momentum-shared/trade-plan.js';
import { isDisplayableSetupPlan, sanitizeSetupPlan } from '../packages/dashboard/src/setups.js';

const EQUITY = 463_813;

describe('computePortfolioHeat — real saved stops', () => {
  it('uses (close - stop) x qty / equity when a stop is saved', () => {
    const h = computePortfolioHeat(
      [{ ticker: 'SQURPHARMA', qty: 732, price: 214.05, last_close: 209.1, stop_level: 205.36 }],
      EQUITY,
    );
    expect(h.withStop).toBe(1);
    expect(h.proxied).toBe(0);
    expect(h.heat).toBeCloseTo((732 * (209.1 - 205.36)) / EQUITY, 10);
  });

  it('clamps to zero when close is already at/below the stop', () => {
    const h = computePortfolioHeat([{ ticker: 'X', qty: 100, last_close: 9, stop_level: 10 }], EQUITY);
    expect(h.heat).toBe(0);
    expect(h.withStop).toBe(1);
  });

  it('falls back to the 1% proxy only for positions without a stop', () => {
    const h = computePortfolioHeat(
      [
        { ticker: 'A', qty: 10, last_close: 50, stop_level: 45 },
        { ticker: 'B', qty: 10, last_close: 50 },
      ],
      EQUITY,
    );
    expect(h.proxied).toBe(1);
    expect(h.heat).toBeCloseTo(50 / EQUITY + PROXY_POSITION_RISK, 10);
  });

  it('excludes suspended/stale positions without a stop (GIB) and reports them', () => {
    const h = computePortfolioHeat([{ ticker: 'GIB', qty: 4000, last_close: 1.7, stale: true }], EQUITY);
    expect(h.heat).toBe(0);
    expect(h.excluded).toEqual(['GIB']);
  });

  it('uses avg cost (price) as the mark when last_close is missing', () => {
    const h = computePortfolioHeat([{ ticker: 'A', qty: 10, price: 20, stop_level: 18 }], 1000);
    expect(h.heat).toBeCloseTo(0.02, 10);
  });
});

function gate(positions: Record<string, unknown>[], actualRiskAmount = 1800) {
  return evaluateGates({
    mode: 'momentum',
    ms: { avg_daily_value_bdt: 50_000_000, circuit_state: 'normal' },
    portfolio: { total_value_bdt: 400_000, positions },
    sector: 'Bank',
    positionValue: 36_000,
    capital: EQUITY,
    actualRiskAmount,
    capped: false,
    riskReward: 2,
    flags: [],
    reasoning: [],
  }).gates.heat;
}

describe('heat gate', () => {
  const tiny = Array.from({ length: 17 }, (_, i) => ({ ticker: `T${i}`, qty: 1, last_close: 30, stop_level: 29 }));

  it('passes for many tiny positions with saved stops (no more flat 1% each)', () => {
    const g = gate([...tiny, { ticker: 'GIB', qty: 4000, last_close: 1.7, stale: true }]);
    expect(g.pass).toBe(true);
    expect(g.detail).toContain('17 at saved stops');
    expect(g.detail).toContain('GIB');
  });

  it('still fails with 18 stop-less positions (old proxy behaviour)', () => {
    const g = gate(Array.from({ length: 18 }, (_, i) => ({ ticker: `N${i}`, qty: 1, last_close: 30 })));
    expect(g.pass).toBe(false);
  });

  it('keeps the 6% cap: real risk above 6% fails', () => {
    expect(HEAT_CAP).toBe(0.06);
    const g = gate([{ ticker: 'BIG', qty: 10_000, last_close: 50, stop_level: 47 }]); // 30k = 6.47%
    expect(g.pass).toBe(false);
  });
});

describe('degenerate plans are never produced or sized', () => {
  const account = { equity: EQUITY, risk_pct_per_trade: 1, max_position_pct: 20 };

  it('rejects entry = stop = target (suspended GIB 1.7/1.7/1.7)', () => {
    expect(
      buildSizedPlan({ strategy: 'minervini-sepa', direction: 'buy', status: 'watch', entry: 1.7, stopLoss: 1.7, takeProfit1: 1.7, account }),
    ).toBeNull();
  });

  it('rejects levels that differ only by float noise (ATR = 0)', () => {
    expect(
      buildSizedPlan({ strategy: 'minervini-sepa', direction: 'buy', status: 'watch', entry: 1.70001, stopLoss: 1.69999, takeProfit1: 1.70004, account }),
    ).toBeNull();
  });

  it('rejects stop >= entry for a long', () => {
    expect(buildSizedPlan({ strategy: 's', direction: 'buy', status: 'actionable', entry: 10, stopLoss: 10.5, takeProfit1: 12, account })).toBeNull();
  });

  it('still sizes a valid long', () => {
    const p = buildSizedPlan({ strategy: 's', direction: 'buy', status: 'actionable', entry: 62.8, stopLoss: 60.19, takeProfit1: 68.03, account });
    expect(p?.quantity).toBeGreaterThan(0);
  });

  it('sanitizer zeroes sizing on an invalid long and hides it from setups', () => {
    const plan = sanitizeSetupPlan({ direction: 'buy', status: 'watch', entry: 1.7, stop_loss: 1.7, take_profit_1: 1.7, quantity: 54566, position_value: 92762.2, risk_amount: 0 });
    expect(plan.quantity).toBeNull();
    expect(plan.position_value).toBeNull();
    expect(isDisplayableSetupPlan(plan)).toBe(false);
    expect(isDisplayableSetupPlan({ direction: 'buy', status: 'actionable', entry: 10, stop_loss: 9, take_profit_1: 12 })).toBe(true);
  });
});
