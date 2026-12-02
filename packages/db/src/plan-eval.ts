/**
 * Pure outcome simulation for tracked trade plans against daily OHLCV bars.
 * Conservative fill model for end-of-day data:
 * - A pending buy fills when a bar trades at/above the entry (stop-order
 *   semantics for breakout entries); fill price is max(entry, open) to charge
 *   gap-ups against the trade.
 * - Once open, the stop is checked before the target on every bar: if a bar's
 *   low touches the stop, the trade is stopped even if the same bar also
 *   reached the target. Gap-downs exit at the open below the stop.
 * - Pending plans expire after `expiryBars` bars without a fill.
 */

export interface EvalBar {
  tradeDate: string;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface PlanForEval {
  direction: string;
  /** 'stop' (breakout above market; default) or 'limit' (reversal at/below market). */
  entryType?: string | null;
  entry: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit2?: number | null;
  riskPerShare?: number | null;
  filledDate?: string | null;
  filledPrice?: number | null;
}

export interface PlanOutcome {
  status: 'pending' | 'open' | 'stopped' | 'target1' | 'target2' | 'expired';
  filledDate: string | null;
  filledPrice: number | null;
  closedDate: string | null;
  closedPrice: number | null;
  rMultiple: number | null;
}

const round2 = (x: number) => Math.round(x * 100) / 100;

/** Corrupt daily bars (zero/negative prices, inverted high/low) must not fill or stop trades. */
function isValidBar(b: EvalBar): boolean {
  return b.open > 0 && b.high > 0 && b.low > 0 && b.close > 0 && b.high >= b.low;
}

export function simulatePlanOutcome(
  plan: PlanForEval,
  rawBars: EvalBar[],
  expiryBars = 10,
): PlanOutcome {
  const bars = rawBars.filter(isValidBar);
  const out: PlanOutcome = {
    status: 'pending',
    filledDate: plan.filledDate ?? null,
    filledPrice: plan.filledPrice ?? null,
    closedDate: null,
    closedPrice: null,
    rMultiple: null,
  };
  if (plan.direction !== 'buy') return out;

  const limitEntry = plan.entryType === 'limit';
  const maxChase = plan.entry * 1.05;

  let i = 0;
  if (out.filledPrice == null) {
    let waited = 0;
    for (; i < bars.length; i++) {
      const bar = bars[i]!;
      if (limitEntry) {
        // Limit order at the entry: fills when price trades down to it; a
        // gap-down open fills at the (better) open.
        if (bar.low <= plan.entry) {
          out.filledPrice = round2(Math.min(plan.entry, bar.open));
          out.filledDate = bar.tradeDate;
          out.status = 'open';
          break;
        }
      } else if (bar.high >= plan.entry && bar.open <= maxChase) {
        // Buy-stop with a 5% chase cap: never fill more than 5% above the
        // planned entry — a wider gap-up means the setup is missed, not chased.
        out.filledPrice = round2(Math.min(Math.max(plan.entry, bar.open), maxChase));
        out.filledDate = bar.tradeDate;
        out.status = 'open';
        break;
      }
      waited += 1;
      if (waited >= expiryBars) {
        out.status = 'expired';
        return out;
      }
    }
    if (out.filledPrice == null) return out;
  } else {
    out.status = 'open';
    i = bars.findIndex((b) => out.filledDate != null && b.tradeDate > out.filledDate);
    if (i === -1) i = bars.length;
  }

  const fill = out.filledPrice;
  const risk = plan.riskPerShare && plan.riskPerShare > 0 ? plan.riskPerShare : fill - plan.stopLoss;
  if (risk <= 0) return out;

  for (; i < bars.length; i++) {
    const bar = bars[i]!;
    // Same-bar fill: stop can still trigger after the fill (intraday order unknown) — conservative.
    if (bar.low <= plan.stopLoss) {
      const exit = bar.open < plan.stopLoss ? bar.open : plan.stopLoss;
      out.status = 'stopped';
      out.closedDate = bar.tradeDate;
      out.closedPrice = round2(exit);
      out.rMultiple = round2((exit - fill) / risk);
      return out;
    }
    if (plan.takeProfit2 != null && bar.high >= plan.takeProfit2) {
      out.status = 'target2';
      out.closedDate = bar.tradeDate;
      out.closedPrice = round2(plan.takeProfit2);
      out.rMultiple = round2((plan.takeProfit2 - fill) / risk);
      return out;
    }
    if (bar.high >= plan.takeProfit1) {
      out.status = 'target1';
      out.closedDate = bar.tradeDate;
      out.closedPrice = round2(plan.takeProfit1);
      out.rMultiple = round2((plan.takeProfit1 - fill) / risk);
      return out;
    }
  }
  return out;
}
