/**
 * Shared sized trade-plan contract. Every momentum strategy emits one of these
 * (when a plan can be derived) so downstream surfaces — the setups screen, the
 * journal, the briefing — consume a single shape.
 *
 * DSE constraint: short selling is not available. Sell-direction plans are
 * exit/avoid advisories (close longs, do not initiate), never short entries.
 */

export interface AccountConfig {
  equity: number;
  risk_pct_per_trade: number;
  max_position_pct: number;
  /** Purchasing power minus reserve for this book; caps buy quantity when present. */
  deployable_cash_bdt?: number | null;
}

export interface SizedTradePlan {
  strategy: string;
  direction: 'buy' | 'sell';
  status: 'actionable' | 'watch';
  /** 'stop': breakout entry above market (fill on trade through, max 5% chase). 'limit': reversal entry at/below market (fill on touch). */
  entry_type: 'stop' | 'limit';
  entry: number;
  stop_loss: number;
  take_profit_1: number;
  take_profit_2: number | null;
  risk_per_share: number;
  risk_reward_tp1: number;
  risk_reward_tp2: number | null;
  quantity: number | null;
  position_value: number | null;
  risk_amount: number | null;
  risk_pct_per_trade: number;
  max_position_pct: number | null;
  equity: number | null;
  sizing_capped_by: 'risk' | 'max_position' | 'cash' | null;
  notes: string[];
}

const DEFAULT_RISK_PCT = 1;
const DEFAULT_MAX_POSITION_PCT = 20;
/** Smallest meaningful distance between entry, stop and target (one paisa-rounded tick). */
export const MIN_LEVEL_GAP = 0.01;

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

/**
 * Read the account block injected into the skill payload (data.account).
 * The ingest contract builder supplies { capital_bdt, risk_per_trade_pct }
 * from the portfolio account; { equity, risk_pct_per_trade } is also accepted.
 */
export function readAccount(data: Record<string, unknown>): AccountConfig | null {
  const acc = data.account as Record<string, unknown> | undefined;
  if (!acc) return null;
  const equity = Number(acc.equity ?? acc.capital_bdt);
  if (!Number.isFinite(equity) || equity <= 0) return null;
  const riskPct = Number(acc.risk_pct_per_trade ?? acc.risk_per_trade_pct);
  const maxPosPct = Number(acc.max_position_pct);
  return {
    equity,
    risk_pct_per_trade: Number.isFinite(riskPct) && riskPct > 0 ? Math.min(riskPct, 5) : DEFAULT_RISK_PCT,
    max_position_pct: Number.isFinite(maxPosPct) && maxPosPct > 0 ? Math.min(maxPosPct, 100) : DEFAULT_MAX_POSITION_PCT,
    ...(acc.deployable_cash_bdt != null && Number.isFinite(Number(acc.deployable_cash_bdt))
      ? { deployable_cash_bdt: Math.max(0, Number(acc.deployable_cash_bdt)) }
      : {}),
  };
}

export function buildSizedPlan(opts: {
  strategy: string;
  direction: 'buy' | 'sell';
  status: 'actionable' | 'watch';
  entryType?: 'stop' | 'limit';
  entry: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit2?: number | null;
  account?: AccountConfig | null;
  riskPctPerTrade?: number;
  notes?: string[];
}): SizedTradePlan | null {
  if (!Number.isFinite(opts.entry) || !Number.isFinite(opts.stopLoss) || !Number.isFinite(opts.takeProfit1)) return null;
  // Work on the published (2-dp) levels: a flat / suspended series (ATR = 0) can yield
  // levels that differ only by float noise and all round to the same price
  // (e.g. entry = stop = target = 1.7) - that is not a plan and must never be sized.
  const entry = round2(opts.entry);
  const stopLoss = round2(opts.stopLoss);
  const takeProfit1 = round2(opts.takeProfit1);
  if (entry <= 0 || stopLoss <= 0 || takeProfit1 <= 0) return null;

  const riskPerShare = round2(opts.direction === 'buy' ? entry - stopLoss : stopLoss - entry);
  const rewardTp1 = round2(opts.direction === 'buy' ? takeProfit1 - entry : entry - takeProfit1);
  if (riskPerShare < MIN_LEVEL_GAP || rewardTp1 < MIN_LEVEL_GAP) return null;

  const tp2 = opts.takeProfit2 ?? null;
  const rewardTp2 = tp2 != null ? (opts.direction === 'buy' ? tp2 - entry : entry - tp2) : null;

  const notes = [...(opts.notes ?? [])];
  if (opts.direction === 'sell') {
    notes.push('DSE does not permit short selling — treat as exit/avoid guidance, not a short entry.');
  }

  const account = opts.account ?? null;
  const riskPct = account?.risk_pct_per_trade ?? opts.riskPctPerTrade ?? DEFAULT_RISK_PCT;

  let quantity: number | null = null;
  let positionValue: number | null = null;
  let riskAmount: number | null = null;
  let cappedBy: 'risk' | 'max_position' | 'cash' | null = null;

  if (account && opts.direction === 'buy') {
    const riskQty = Math.floor((account.equity * riskPct) / 100 / riskPerShare);
    const capQty = Math.floor((account.equity * account.max_position_pct) / 100 / entry);
    const cashQty =
      account.deployable_cash_bdt != null ? Math.floor(account.deployable_cash_bdt / (entry * 1.004)) : Infinity;
    quantity = Math.max(0, Math.min(riskQty, capQty, cashQty));
    cappedBy = quantity === 0 ? null : cashQty < Math.min(riskQty, capQty) ? 'cash' : riskQty <= capQty ? 'risk' : 'max_position';
    positionValue = round2(quantity * entry);
    riskAmount = round2(quantity * riskPerShare);
    if (quantity === 0) {
      notes.push(
        account.deployable_cash_bdt != null && account.deployable_cash_bdt < entry * 1.004
          ? 'Deployable cash is below the price of one share - fund the book or skip.'
          : 'Risk budget too small for even one share at this stop distance — skip or widen the account risk setting.',
      );
    }
  } else if (!account) {
    notes.push('No account configured — quantities omitted. Set account equity to get position sizes.');
  }

  return {
    strategy: opts.strategy,
    direction: opts.direction,
    status: opts.status,
    entry_type: opts.entryType ?? 'stop',
    entry: round2(entry),
    stop_loss: round2(stopLoss),
    take_profit_1: round2(takeProfit1),
    take_profit_2: tp2 != null ? round2(tp2) : null,
    risk_per_share: round2(riskPerShare),
    risk_reward_tp1: round2(rewardTp1 / riskPerShare),
    risk_reward_tp2: rewardTp2 != null ? round2(rewardTp2 / riskPerShare) : null,
    quantity,
    position_value: positionValue,
    risk_amount: riskAmount,
    risk_pct_per_trade: riskPct,
    max_position_pct: account?.max_position_pct ?? null,
    equity: account?.equity ?? null,
    sizing_capped_by: cappedBy,
    notes,
  };
}
