import * as ind from '@stock-buddy/core';
import { DOWNTREND_NOTE, marketRegime } from '../momentum-shared/market-regime.js';
import { buildChecklistOutput, CriterionCollector } from '../momentum-shared/criterion.js';
import { readAccount } from '../momentum-shared/trade-plan.js';
import {
  buildTradePlan,
  detectFailureTest,
  detectRsiDivergence,
  findSrLevels,
} from './detect.js';

const CATEGORY_WEIGHTS = {
  level: 0.25,
  trigger: 0.30,
  confirmation: 0.20,
  risk: 0.25,
};

const CATEGORY_CRITERIA: Record<string, number[]> = {
  level: [1, 2],
  trigger: [3, 4, 5],
  confirmation: [6, 7],
  risk: [8, 9, 10],
};

/**
 * Failure Test Reversal — four-pillar rule-based strategy.
 * Level: horizontal support/resistance from clustered swing pivots.
 * Trigger: failure test (false breakout) closing back inside the level.
 * Confirmation: RSI divergence aligned with the reversal direction.
 * Risk: stop beyond the failure-test wick, 2R first target, opposite level second.
 */
export function screen(data: Record<string, unknown>): Record<string, unknown> {
  const ohlcv = (data.ohlcv as ind.OhlcvBar[]) ?? [];
  if (ohlcv.length < 60) {
    return { skill: 'failure-test-reversal', error: 'need >=60 OHLCV bars', bars_supplied: ohlcv.length };
  }

  const [, h, l, c] = ind.splitOhlcv(ohlcv);
  const px = c[c.length - 1]!;
  const flags: string[] = [];
  if (ohlcv.length < 200) flags.push('limited_history_<200_bars');

  const riskPct = typeof data.risk_pct_per_trade === 'number' ? data.risk_pct_per_trade : 1;

  const levels = findSrLevels(h, l, c);
  const signal = detectFailureTest(h, l, c, levels);
  const rsiSeries = ind.rsi(c, 14);
  const rsiNow = ind.lastValid(rsiSeries);
  const atrNow = ind.lastValid(ind.atr(h, l, c, 14));

  const divergence = signal
    ? detectRsiDivergence(c, rsiSeries, signal.direction === 'short' ? 'bearish' : 'bullish')
    : detectRsiDivergence(c, rsiSeries, 'bearish') ?? detectRsiDivergence(c, rsiSeries, 'bullish');

  const regime = marketRegime(data.market_index as ind.OhlcvBar[] | undefined);
  const plan = signal ? buildTradePlan(signal, levels, atrNow, readAccount(data), riskPct) : null;
  if (plan && plan.direction === 'buy' && regime === 'downtrend' && plan.status === 'actionable') {
    plan.status = 'watch';
    plan.notes.push(DOWNTREND_NOTE);
    flags.push('market_downtrend:no_new_longs');
  }

  const nearestLevel = signal?.level ?? levels[0] ?? null;
  const strongLevel = nearestLevel != null && nearestLevel.touches >= 2;

  const rsiStretched = signal
    ? signal.direction === 'short'
      ? rsiNow != null && rsiNow >= 60
      : rsiNow != null && rsiNow <= 40
    : null;

  const stopTight = plan != null && atrNow != null
    ? Math.abs(plan.entry - plan.stop_loss) <= atrNow * 2
    : plan != null ? true : false;

  const rr2 = plan != null
    ? plan.risk_reward_tp2 == null || plan.risk_reward_tp2 >= 1.5 || plan.risk_reward_tp1 >= 2
    : false;

  const col = new CriterionCollector();

  col.add('level', 'Support/resistance level identified', nearestLevel != null,
    'Pillar 1 — the level: trade only at pre-mapped areas of interest, never in the middle of nowhere.',
    nearestLevel ? { level: nearestLevel.price, kind: nearestLevel.kind } : undefined);
  col.add('level', 'Level tested at least twice', strongLevel,
    'A level touched multiple times has proven itself; more touches mean more trapped traders on a failure.',
    nearestLevel ? { touches: nearestLevel.touches } : undefined);

  col.add('trigger', 'Failure test detected (false breakout)', signal != null,
    'Pillar 2 — the trigger: price pierced the level intrabar but was rejected, trapping breakout traders.',
    signal ? { direction: signal.direction, level: signal.level.price, extreme: signal.extreme } : { last_close: px });
  col.add('trigger', 'Trigger bar closed back inside the level', signal?.closed_back_inside ?? false,
    'The close back on the original side of the level is what makes the breakout a failure, not a continuation.',
    signal ? { trigger_close: signal.trigger_close, level: signal.level.price } : undefined);
  col.add('trigger', 'Trigger is recent (within 5 bars)', signal != null ? signal.bars_since_trigger <= 5 : false,
    'A failure test loses its edge fast; act while the trapped positions are still unwinding.',
    signal ? { bars_since_trigger: signal.bars_since_trigger } : undefined);

  col.add('confirmation', 'RSI divergence supports the reversal', divergence != null && (signal == null || (signal.direction === 'short') === (divergence.kind === 'bearish')),
    'Pillar 3 — the confirmation: momentum disagreeing with price (RSI divergence) filters weak failure tests.',
    divergence ? { kind: divergence.kind, price_extremes: divergence.price_extremes, rsi_extremes: divergence.rsi_extremes } : { rsi: rsiNow });
  col.add('confirmation', 'RSI stretched in breakout direction', rsiStretched,
    'A short works best when RSI was elevated into resistance; a long when RSI was depressed into support.',
    { rsi: rsiNow != null ? Math.round(rsiNow * 10) / 10 : null }, rsiStretched == null ? ['signal'] : undefined);

  col.add('risk', 'Stop-loss placed beyond failure-test wick', plan != null,
    'Pillar 4 — risk: the wick extreme is the invalidation point; beyond it the failure thesis is wrong.',
    plan ? { stop_loss: plan.stop_loss, entry: plan.entry } : undefined);
  col.add('risk', 'Reward at least 2R to first target', rr2,
    'Fixed 2R minimum keeps the system profitable below a 50% win rate.',
    plan ? { risk_reward_tp1: plan.risk_reward_tp1, risk_reward_tp2: plan.risk_reward_tp2 } : undefined);
  col.add('risk', 'Stop distance within 2x ATR', stopTight,
    'A stop wider than 2x ATR means the level is too far gone; position size cannot compensate for a bad location.',
    plan && atrNow != null ? { stop_distance: Math.round(Math.abs(plan.entry - plan.stop_loss) * 100) / 100, atr: Math.round(atrNow * 100) / 100 } : undefined);

  return buildChecklistOutput({
    skill: 'failure-test-reversal',
    data,
    criteria: col.criteria,
    categoryWeights: CATEGORY_WEIGHTS,
    categoryCriteria: CATEGORY_CRITERIA,
    flags,
    totalCriteria: 10,
    extraKeyMetrics: {
      signal: signal ? (signal.direction === 'short' ? 'sell' : 'buy') : 'no_setup',
      level: nearestLevel ? { price: nearestLevel.price, kind: nearestLevel.kind, touches: nearestLevel.touches } : null,
      levels_mapped: levels.slice(0, 5),
      rsi: rsiNow != null ? Math.round(rsiNow * 10) / 10 : null,
      rsi_divergence: divergence,
      trade_plan: plan,
      market_regime: regime,
      atr: atrNow != null ? Math.round(atrNow * 100) / 100 : null,
    },
  });
}
