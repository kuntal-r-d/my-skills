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

/** A tracked plan row as the scoreboard needs it (DB row + ticker symbol). */
export interface ScoreboardPlan {
  id?: number;
  symbol: string;
  strategy: string;
  status: string;
  paper?: boolean | null;
  signalDate: string;
  entry: number;
  stopLoss: number;
  takeProfit1: number;
  riskPerShare?: number | null;
  quantity?: number | null;
  filledDate?: string | null;
  filledPrice?: number | null;
  closedDate?: string | null;
  closedPrice?: number | null;
  rMultiple?: number | null;
}

export interface ScoreboardMark {
  close: number;
  date: string;
}

const CLOSED_STATUSES = new Set(['stopped', 'target1', 'target2']);

function daysBetween(from: string, to: string): number {
  return Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000));
}

/**
 * Paper-trading scoreboard. Closed trades (stopped / target1 / target2) give the
 * realized win rate and average R; open trades are marked to the latest close
 * (unrealized R and BDT). P&L is gross of commission. Advisory (sell) and
 * expired plans are counted but never scored.
 */
export function paperScoreboard(
  plans: ScoreboardPlan[],
  marks: Map<string, ScoreboardMark>,
  opts: { paperOnly?: boolean; since?: string } = {},
) {
  const rows = plans.filter(
    (p) => (!opts.paperOnly || p.paper !== false) && (!opts.since || p.signalDate >= opts.since),
  );
  const counts: Record<string, number> = {};
  let wins = 0;
  let closedN = 0;
  let totalR = 0;
  let realizedBdt = 0;
  let unrealizedR = 0;
  let unrealizedBdt = 0;
  const byStrategy = new Map<string, { closed: number; wins: number; totalR: number; open: number; pending: number }>();
  const trades = rows.map((p) => {
    counts[p.status] = (counts[p.status] ?? 0) + 1;
    const s = byStrategy.get(p.strategy) ?? { closed: 0, wins: 0, totalR: 0, open: 0, pending: 0 };
    const qty = p.quantity ?? 0;
    const fill = p.filledPrice ?? null;
    const risk = p.riskPerShare && p.riskPerShare > 0 ? p.riskPerShare : fill != null ? fill - p.stopLoss : null;
    const mark = marks.get(p.symbol) ?? null;
    let r: number | null = null;
    let pnl: number | null = null;
    let exitOrMark: number | null = null;
    let daysHeld: number | null = null;
    if (CLOSED_STATUSES.has(p.status) && fill != null && p.closedPrice != null) {
      exitOrMark = p.closedPrice;
      r = p.rMultiple ?? (risk ? round2((p.closedPrice - fill) / risk) : null);
      pnl = round2((p.closedPrice - fill) * qty);
      daysHeld = p.filledDate && p.closedDate ? daysBetween(p.filledDate, p.closedDate) : null;
      closedN += 1;
      s.closed += 1;
      if ((r ?? 0) > 0) {
        wins += 1;
        s.wins += 1;
      }
      totalR += r ?? 0;
      s.totalR += r ?? 0;
      realizedBdt += pnl;
    } else if (p.status === 'open' && fill != null) {
      s.open += 1;
      if (mark) {
        exitOrMark = mark.close;
        r = risk ? round2((mark.close - fill) / risk) : null;
        pnl = round2((mark.close - fill) * qty);
        daysHeld = p.filledDate ? daysBetween(p.filledDate, mark.date) : null;
        unrealizedR += r ?? 0;
        unrealizedBdt += pnl;
      }
    } else if (p.status === 'pending') {
      s.pending += 1;
      exitOrMark = mark?.close ?? null;
    }
    byStrategy.set(p.strategy, s);
    return {
      id: p.id ?? null,
      symbol: p.symbol,
      strategy: p.strategy,
      status: p.status,
      signal_date: p.signalDate,
      entry: p.entry,
      stop: p.stopLoss,
      target: p.takeProfit1,
      quantity: p.quantity ?? null,
      filled_date: p.filledDate ?? null,
      filled_price: fill,
      exit_or_mark: exitOrMark,
      r_multiple: r,
      pnl_bdt: pnl,
      days_held: daysHeld,
    };
  });
  return {
    totals: {
      tracked: rows.length,
      pending: counts.pending ?? 0,
      open: counts.open ?? 0,
      closed: closedN,
      expired: counts.expired ?? 0,
      wins,
      losses: closedN - wins,
      win_rate: closedN ? Math.round((wins / closedN) * 1000) / 10 : null,
      avg_r: closedN ? round2(totalR / closedN) : null,
      total_r: round2(totalR),
      realized_pnl_bdt: round2(realizedBdt),
      open_unrealized_r: round2(unrealizedR),
      open_unrealized_pnl_bdt: round2(unrealizedBdt),
    },
    by_strategy: Object.fromEntries(
      [...byStrategy.entries()].map(([k, v]) => [
        k,
        {
          closed: v.closed,
          open: v.open,
          pending: v.pending,
          win_rate: v.closed ? Math.round((v.wins / v.closed) * 1000) / 10 : null,
          avg_r: v.closed ? round2(v.totalR / v.closed) : null,
        },
      ]),
    ),
    trades,
    note: 'Paper trading of the agent calls. P&L is gross of commission; fills use the conservative end-of-day model in plan-eval.ts.',
  };
}
