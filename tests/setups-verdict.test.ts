import { describe, expect, it } from 'vitest';
import {
  hasActionableBuyPlan,
  isActionableSetup,
  rankSetup,
  resolveSetupBuySignal,
  type SetupRow,
  type SetupSignalRow,
} from '../packages/dashboard/src/setups.js';

/** Strategy record carrying a trade plan, as momentum_trading.strategies stores it. */
function strat(status: 'actionable' | 'watch', direction: 'buy' | 'sell', score: number) {
  return {
    score,
    key_metrics: { trade_plan: { status, direction, entry: 100, stop_loss: 95, take_profit_1: 115 } },
  };
}

/** A setups row whose snapshot has no persisted daily_buy_signal, forcing a recompute. */
function row(opts: {
  strategies: Record<string, unknown>;
  closesNewestFirst?: number[];
  sma50?: number;
  sma200?: number;
  rsi14?: number;
  trend?: number;
  rating?: string;
  persisted?: unknown;
}): SetupSignalRow {
  return {
    asOf: '2026-09-03',
    payloadAsOf: '2026-09-03',
    buySignalJson: opts.persisted != null ? JSON.stringify(opts.persisted) : null,
    strategiesJson: JSON.stringify(opts.strategies),
    momentumSummaryJson: JSON.stringify({ consensus_score: 0.7 }),
    synthesisMomentumJson: JSON.stringify({ composite_1_10: 7, rating: opts.rating ?? 'buy' }),
    technicalCardJson: JSON.stringify({
      sub_scores: opts.trend != null ? { trend: opts.trend } : {},
      key_metrics: {
        ...(opts.sma50 != null ? { sma_50: opts.sma50 } : {}),
        ...(opts.sma200 != null ? { sma_200: opts.sma200 } : {}),
        ...(opts.rsi14 != null ? { rsi_14: opts.rsi14 } : {}),
      },
    }),
    recentClosesJson: JSON.stringify(opts.closesNewestFirst ?? Array(10).fill(100)),
  };
}

/** A rendered setups row: the strategy plan plus the ticker verdict that governs it. */
function setupRow(plan: Record<string, unknown>, verdict: string | null, stale = false, score = 0.9): SetupRow {
  return { stale, score, plan, buy_signal: verdict ? ({ verdict } as never) : null };
}

describe('resolveSetupBuySignal', () => {
  it('returns the persisted signal verbatim so setups and ticker detail cannot disagree', () => {
    const persisted = { verdict: 'AVOID', rationale: 'persisted', confidence: 0.4 };
    const signal = resolveSetupBuySignal(
      row({ strategies: { minervini_sepa: strat('actionable', 'buy', 0.9) }, persisted }),
    );
    expect(signal?.verdict).toBe('AVOID');
    expect(signal?.rationale).toBe('persisted');
  });

  it('recomputes when the snapshot predates the signal', () => {
    const signal = resolveSetupBuySignal(
      row({
        strategies: {
          minervini_sepa: strat('actionable', 'buy', 0.9),
          darvas_box: strat('actionable', 'buy', 0.8),
        },
        sma50: 90,
        sma200: 80,
        rsi14: 55,
      }),
    );
    expect(signal?.verdict).toBe('BUY');
  });

  it('reads recent closes newest-first, so the over-extension guard sees the real last close', () => {
    // Newest close 120 against a 10-day MA of 102 is +17.6% - the guard must downgrade to WAIT.
    const signal = resolveSetupBuySignal(
      row({
        strategies: {
          minervini_sepa: strat('actionable', 'buy', 0.9),
          darvas_box: strat('actionable', 'buy', 0.8),
        },
        closesNewestFirst: [120, 100, 100, 100, 100, 100, 100, 100, 100, 100],
        sma50: 90,
        sma200: 80,
        rsi14: 55,
      }),
    );
    expect(signal?.verdict).toBe('WAIT');
  });

  it('returns null on unparseable strategies rather than throwing', () => {
    const bad = { ...row({ strategies: {} }), strategiesJson: '{not json' };
    expect(resolveSetupBuySignal(bad)).toBeNull();
  });
});

describe('setups rows never contradict the ticker detail verdict', () => {
  it('a lone failure-test reversal in a downtrend is not an actionable setup', () => {
    // The exact shape that made the Setups tab badge BUY while detail said AVOID:
    // the reversal strategy is the only actionable plan, and price is below both key MAs.
    const signal = resolveSetupBuySignal(
      row({
        strategies: {
          failure_test_reversal: strat('actionable', 'buy', 0.9),
          minervini_sepa: strat('watch', 'buy', 0.87),
          darvas_box: strat('watch', 'buy', 0.56),
        },
        sma50: 110,
        sma200: 120,
        rsi14: 38,
      }),
    );
    expect(signal?.verdict).toBe('AVOID');

    const rendered = setupRow({ status: 'actionable', direction: 'buy', entry: 100, stop_loss: 95, take_profit_1: 115 }, signal?.verdict ?? null);
    expect(hasActionableBuyPlan(rendered)).toBe(true); // the strategy plan is still actionable
    expect(isActionableSetup(rendered)).toBe(false); // but the ticker is not a buy
  });

  it('a lone actionable strategy outside a downtrend is WATCH, not an actionable setup', () => {
    const signal = resolveSetupBuySignal(
      row({
        strategies: {
          failure_test_reversal: strat('actionable', 'buy', 0.9),
          darvas_box: strat('watch', 'buy', 0.48),
        },
        sma50: 90,
        sma200: 80,
        rsi14: 45,
      }),
    );
    expect(signal?.verdict).toBe('WATCH');
    expect(isActionableSetup(setupRow({ status: 'actionable', direction: 'buy', entry: 100, stop_loss: 95, take_profit_1: 115 }, 'WATCH'))).toBe(false);
  });

  it('treats a stale snapshot as not actionable even on a BUY verdict', () => {
    expect(isActionableSetup(setupRow({ status: 'actionable', direction: 'buy', entry: 100, stop_loss: 95, take_profit_1: 115 }, 'BUY', true))).toBe(false);
    expect(isActionableSetup(setupRow({ status: 'actionable', direction: 'buy', entry: 100, stop_loss: 95, take_profit_1: 115 }, 'BUY', false))).toBe(true);
  });

  it('treats a missing verdict as not actionable', () => {
    expect(isActionableSetup(setupRow({ status: 'actionable', direction: 'buy', entry: 100, stop_loss: 95, take_profit_1: 115 }, null))).toBe(false);
  });
});

describe('rankSetup', () => {
  it('ranks a consolidated BUY above a downgraded actionable plan', () => {
    const buy = setupRow({ status: 'actionable', direction: 'buy', entry: 100, stop_loss: 95, take_profit_1: 115 }, 'BUY', false, 0.5);
    const downgraded = setupRow({ status: 'actionable', direction: 'buy', entry: 100, stop_loss: 95, take_profit_1: 115 }, 'AVOID', false, 0.9);
    expect(rankSetup(buy)).toBeGreaterThan(rankSetup(downgraded));
  });

  it('orders downgraded rows by verdict severity', () => {
    const plan = { status: 'watch', direction: 'buy' };
    expect(rankSetup(setupRow(plan, 'WAIT'))).toBeGreaterThan(rankSetup(setupRow(plan, 'WATCH')));
    expect(rankSetup(setupRow(plan, 'WATCH'))).toBeGreaterThan(rankSetup(setupRow(plan, 'AVOID')));
  });
});
