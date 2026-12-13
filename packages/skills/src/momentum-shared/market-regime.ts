import * as ind from '@stock-buddy/core';

export type MarketRegime = 'uptrend' | 'downtrend' | 'mixed';

/**
 * DSEX regime from the market index bars (oldest first), as used in the strategy backtest:
 * uptrend = close above a rising 50-day SMA; downtrend = close below a falling 50-day SMA
 * (slope = SMA50 now vs 10 bars ago); anything else is mixed. Null when there is not enough history.
 */
export function marketRegime(mkt: ind.OhlcvBar[] | undefined | null): MarketRegime | null {
  if (!mkt || mkt.length < 61) return null;
  const closes = mkt.map((b) => Number(b.close));
  const s50 = ind.sma(closes, 50);
  const last = closes.length - 1;
  const now = s50[last];
  const prior = s50[last - 10];
  if (now == null || prior == null || !Number.isFinite(now) || !Number.isFinite(prior)) return null;
  const above = closes[last]! > now;
  const rising = now > prior;
  if (above && rising) return 'uptrend';
  if (!above && !rising) return 'downtrend';
  return 'mixed';
}

/** Backtest rule: no new long entries while DSEX is in a downtrend. */
export const DOWNTREND_NOTE = 'DSEX is in a downtrend (below a falling 50-day average) - no new long entries; watch only.';
