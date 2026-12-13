import { buildSizedPlan, type AccountConfig, type SizedTradePlan } from '../momentum-shared/trade-plan.js';

export interface SrLevel {
  price: number;
  kind: 'support' | 'resistance';
  touches: number;
  last_touch_index: number;
}

export interface FailureTestSignal {
  direction: 'long' | 'short';
  level: SrLevel;
  trigger_index: number;
  bars_since_trigger: number;
  extreme: number;
  trigger_close: number;
  closed_back_inside: boolean;
}

export interface RsiDivergence {
  kind: 'bullish' | 'bearish';
  price_extremes: [number, number];
  rsi_extremes: [number, number];
}

export type TradePlan = SizedTradePlan;

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

/** Swing-pivot detection: bar i is a swing high/low if it is the extreme of left+right neighbours. */
function swingPoints(
  highs: number[],
  lows: number[],
  left = 3,
  right = 3,
): { swingHighs: Array<[number, number]>; swingLows: Array<[number, number]> } {
  const swingHighs: Array<[number, number]> = [];
  const swingLows: Array<[number, number]> = [];
  for (let i = left; i < highs.length - right; i++) {
    let isHigh = true;
    let isLow = true;
    for (let j = i - left; j <= i + right; j++) {
      if (j === i) continue;
      if (highs[j]! >= highs[i]!) isHigh = false;
      if (lows[j]! <= lows[i]!) isLow = false;
      if (!isHigh && !isLow) break;
    }
    if (isHigh) swingHighs.push([i, highs[i]!]);
    if (isLow) swingLows.push([i, lows[i]!]);
  }
  return { swingHighs, swingLows };
}

/**
 * Pillar 1 — The Level. Cluster swing pivots into horizontal support/resistance
 * zones; a level is stronger the more times it has been touched.
 */
export function findSrLevels(
  highs: number[],
  lows: number[],
  closes: number[],
  lookback = 120,
  tolerancePct = 1.0,
): SrLevel[] {
  const start = Math.max(0, highs.length - lookback);
  const h = highs.slice(start);
  const l = lows.slice(start);
  const px = closes[closes.length - 1]!;
  const { swingHighs, swingLows } = swingPoints(h, l);

  const cluster = (points: Array<[number, number]>, kind: 'support' | 'resistance'): SrLevel[] => {
    const levels: Array<{ sum: number; touches: number; lastIdx: number }> = [];
    for (const [idx, price] of points) {
      const found = levels.find((lv) => Math.abs(price - lv.sum / lv.touches) / (lv.sum / lv.touches) * 100 <= tolerancePct);
      if (found) {
        found.sum += price;
        found.touches += 1;
        found.lastIdx = Math.max(found.lastIdx, idx);
      } else {
        levels.push({ sum: price, touches: 1, lastIdx: idx });
      }
    }
    return levels.map((lv) => ({
      price: round2(lv.sum / lv.touches),
      kind,
      touches: lv.touches,
      last_touch_index: start + lv.lastIdx,
    }));
  };

  const resistance = cluster(swingHighs, 'resistance').filter((lv) => lv.price >= px * 0.97);
  const support = cluster(swingLows, 'support').filter((lv) => lv.price <= px * 1.03);
  return [...resistance, ...support].sort((a, b) => b.touches - a.touches);
}

/**
 * Pillar 2 — The Trigger. Failure test (false breakout): a bar pierces a level
 * intrabar but closes back on the original side, trapping breakout traders and
 * signalling a reversal. Above resistance -> short; below support -> long.
 */
export function detectFailureTest(
  highs: number[],
  lows: number[],
  closes: number[],
  levels: SrLevel[],
  scanBars = 7,
): FailureTestSignal | null {
  const n = closes.length;
  let best: FailureTestSignal | null = null;
  for (let i = Math.max(0, n - scanBars); i < n; i++) {
    for (const level of levels) {
      if (level.kind === 'resistance' && highs[i]! > level.price && closes[i]! < level.price) {
        const sig: FailureTestSignal = {
          direction: 'short',
          level,
          trigger_index: i,
          bars_since_trigger: n - 1 - i,
          extreme: highs[i]!,
          trigger_close: closes[i]!,
          closed_back_inside: true,
        };
        if (!best || i > best.trigger_index) best = sig;
      }
      if (level.kind === 'support' && lows[i]! < level.price && closes[i]! > level.price) {
        const sig: FailureTestSignal = {
          direction: 'long',
          level,
          trigger_index: i,
          bars_since_trigger: n - 1 - i,
          extreme: lows[i]!,
          trigger_close: closes[i]!,
          closed_back_inside: true,
        };
        if (!best || i > best.trigger_index) best = sig;
      }
    }
  }
  return best;
}

/**
 * Pillar 3 — The Confirmation. RSI divergence: bearish when price makes a higher
 * high while RSI makes a lower high; bullish when price makes a lower low while
 * RSI makes a higher low.
 */
export function detectRsiDivergence(
  closes: number[],
  rsiSeries: (number | null)[],
  wantKind: 'bullish' | 'bearish',
  lookback = 40,
): RsiDivergence | null {
  const n = closes.length;
  const start = Math.max(0, n - lookback);
  const idxs: number[] = [];
  for (let i = start; i < n; i++) if (rsiSeries[i] != null) idxs.push(i);
  if (idxs.length < 10) return null;

  const half = idxs[Math.floor(idxs.length / 2)]!;
  const older = idxs.filter((i) => i < half);
  const recent = idxs.filter((i) => i >= half);
  if (!older.length || !recent.length) return null;

  const pick = (ids: number[], mode: 'max' | 'min') =>
    ids.reduce((acc, i) => {
      const better = mode === 'max' ? closes[i]! > closes[acc]! : closes[i]! < closes[acc]!;
      return better ? i : acc;
    }, ids[0]!);

  if (wantKind === 'bearish') {
    const a = pick(older, 'max');
    const b = pick(recent, 'max');
    if (closes[b]! > closes[a]! && rsiSeries[b]! < rsiSeries[a]!) {
      return { kind: 'bearish', price_extremes: [round2(closes[a]!), round2(closes[b]!)], rsi_extremes: [round2(rsiSeries[a]!), round2(rsiSeries[b]!)] };
    }
  } else {
    const a = pick(older, 'min');
    const b = pick(recent, 'min');
    if (closes[b]! < closes[a]! && rsiSeries[b]! > rsiSeries[a]!) {
      return { kind: 'bullish', price_extremes: [round2(closes[a]!), round2(closes[b]!)], rsi_extremes: [round2(rsiSeries[a]!), round2(rsiSeries[b]!)] };
    }
  }
  return null;
}

/** Longs: skip failure tests whose wick stop is closer than this fraction of entry (backtest rule). */
export const MIN_WICK_PCT = 0.03;
/** Longs: stop distance in ATRs below entry (backtest rule). */
export const LONG_STOP_ATR = 2;

/**
 * Pillar 4 — Risk Management. Stop beyond the failure-test extreme (plus an ATR
 * cushion), first target at 2R, second target at the opposite level. Position
 * size derived from fixed fractional risk (default 1% of capital per trade).
 */
export function buildTradePlan(
  signal: FailureTestSignal,
  levels: SrLevel[],
  atrValue: number | null,
  account: AccountConfig | null = null,
  riskPctPerTrade = 1,
): TradePlan | null {
  const entry = signal.trigger_close;
  const cushion = atrValue != null ? atrValue * 0.25 : Math.abs(entry - signal.extreme) * 0.1;

  if (signal.direction === 'short') {
    const stop = signal.extreme + cushion;
    const riskPerShare = stop - entry;
    if (riskPerShare <= 0) return null;
    const opposite = levels
      .filter((lv) => lv.kind === 'support' && lv.price < entry)
      .sort((a, b) => b.price - a.price)[0];
    return buildSizedPlan({
      strategy: 'failure-test-reversal',
      direction: 'sell',
      status: 'actionable',
      entryType: 'limit',
      entry,
      stopLoss: stop,
      takeProfit1: entry - 2 * riskPerShare,
      takeProfit2: opposite ? opposite.price : null,
      account,
      riskPctPerTrade,
      notes: ['Failed break above resistance — exit longs / avoid; stop beyond the failure-test wick.'],
    });
  }

  // Backtest (Dec 2026): the wick stop was too tight - 35% of stopped longs later hit target and
  // commission ate ~0.25R. Skip wicks under 3% of entry; place the stop at 2x ATR below entry
  // (wick stop only if ATR is unavailable); keep the first target at 2x the wick risk.
  const wickStop = signal.extreme - cushion;
  const wickRisk = entry - wickStop;
  if (wickRisk <= 0) return null;
  if (wickRisk / entry < MIN_WICK_PCT) return null;
  const stop = atrValue != null && atrValue > 0 ? entry - LONG_STOP_ATR * atrValue : wickStop;
  if (entry - stop <= 0) return null;
  const opposite = levels
    .filter((lv) => lv.kind === 'resistance' && lv.price > entry)
    .sort((a, b) => a.price - b.price)[0];
  return buildSizedPlan({
    strategy: 'failure-test-reversal',
    direction: 'buy',
    status: 'actionable',
    entryType: 'limit',
    entry,
    stopLoss: stop,
    takeProfit1: entry + 2 * wickRisk,
    takeProfit2: opposite ? opposite.price : null,
    account,
    riskPctPerTrade,
    notes: ['Failed break below support (spring) — buy at the trigger close; stop 2x ATR below entry (backtest rule).'],
  });
}
