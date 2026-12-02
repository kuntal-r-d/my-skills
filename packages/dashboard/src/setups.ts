/**
 * Setups-tab row assembly.
 *
 * The Setups tab and the ticker detail page must never disagree about whether a name is a
 * buy: detail shows the ticker-level consolidated daily momentum verdict, so the setups
 * rows carry that same verdict rather than deriving a status from a single strategy's plan.
 * A lone actionable strategy is not a buy signal - computeDailyBuySignal is what decides.
 */
import { computeDailyBuySignal, isValidLongPlan, type DailyBuySignal } from '@stock-buddy/ingest';

/** No daily bar for more than this many calendar days = suspended / non-trading. */
export const SETUP_STALE_BAR_DAYS = 14;

/**
 * Older snapshots may carry a BUY computed before the staleness rule existed. When the
 * ticker's last bar is older than the stale window, force the verdict to a no-signal AVOID
 * so a suspended name (GIB, ACI, IBNSINA, ...) never surfaces as a buy anywhere.
 */
export function applyBarStaleness(
  signal: DailyBuySignal | null,
  lastTradeDate: string | null | undefined,
  today: string = new Date().toISOString().slice(0, 10),
  staleAfterDays = SETUP_STALE_BAR_DAYS,
): { signal: DailyBuySignal | null; barStale: boolean } {
  const last = lastTradeDate ? String(lastTradeDate).slice(0, 10) : null;
  if (!last) return { signal, barStale: false };
  const days = Math.floor((Date.parse(today) - Date.parse(last)) / 86_400_000);
  if (!(days > staleAfterDays)) return { signal, barStale: false };
  return {
    barStale: true,
    signal: {
      ...(signal ?? { asOf: null, primaryStrategy: null, rsi: null, pctVs10ma: null }),
      verdict: 'AVOID',
      confidence: 0,
      entry: null,
      stop: null,
      target: null,
      actionableCount: 0,
      rationale: `No trade since ${last} (${days} days) - suspended or non-trading; no signal`,
      stale: true,
      lastBarDate: last,
    } as DailyBuySignal,
  };
}

export const SETUP_STRATEGY_LABELS: Record<string, string> = {
  minervini_sepa: 'Minervini SEPA',
  can_slim: 'CAN SLIM',
  darvas_box: 'Darvas Box',
  livermore_pivot: 'Livermore Pivot',
  failure_test_reversal: 'Failure Test Reversal',
};

/** Ordering weight for the ticker-level consolidated verdict (best first). */
const SETUP_VERDICT_RANK: Record<string, number> = { BUY: 4, WAIT: 3, WATCH: 2, AVOID: 1 };

/** The snapshot columns listTradeSetupRows extracts for the consolidated verdict. */
export interface SetupSignalRow {
  asOf: string | null;
  payloadAsOf: string | null;
  buySignalJson: string | null;
  strategiesJson: string | null;
  momentumSummaryJson: string | null;
  synthesisMomentumJson: string | null;
  technicalCardJson: string | null;
  recentClosesJson: string | null;
}

/** json_extract may hand back a JSON string or an already-parsed value depending on the driver. */
export function parseJsonColumn<T>(value: unknown): T | null {
  if (value == null) return null;
  if (typeof value === 'object') return value as T;
  if (typeof value !== 'string') return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

/**
 * Resolve the ticker-level consolidated verdict for a setups row.
 *
 * Prefers the persisted signal, which is also what the ticker detail read prefers, so both
 * surfaces show the identical verdict. When the snapshot predates the signal it is
 * recomputed from the same payload branches; only the last 10 closes are needed, because
 * that is all the over-extension guard reads (last close plus the 10-day MA).
 */
export function resolveSetupBuySignal(row: SetupSignalRow): DailyBuySignal | null {
  const persisted = parseJsonColumn<DailyBuySignal>(row.buySignalJson);
  if (persisted?.verdict) return persisted;

  const strategies = parseJsonColumn<Record<string, unknown>>(row.strategiesJson);
  if (!strategies) return null;

  const closesDesc = parseJsonColumn<number[]>(row.recentClosesJson) ?? [];
  const ohlcv = [...closesDesc].reverse().map((close) => ({ close }));

  try {
    return computeDailyBuySignal(
      {
        as_of: row.payloadAsOf ?? row.asOf,
        momentum_trading: {
          strategies,
          summary: parseJsonColumn<Record<string, unknown>>(row.momentumSummaryJson) ?? {},
        },
        synthesis: { momentum: parseJsonColumn<Record<string, unknown>>(row.synthesisMomentumJson) ?? {} },
        agent_cards: { technical: parseJsonColumn<Record<string, unknown>>(row.technicalCardJson) ?? {} },
      },
      ohlcv,
    );
  } catch {
    return null;
  }
}

/**
 * A buy-direction plan whose levels are not stop < entry < target (e.g. a degenerate plan on
 * a suspended name's flat bars) is downgraded to a non-actionable watch so no surface ever
 * renders an inverted or zero-risk long. Sell-direction plans are returned unchanged.
 */
export function sanitizeSetupPlan(plan: Record<string, unknown>): Record<string, unknown> {
  const valid = isValidLongPlan(plan as Parameters<typeof isValidLongPlan>[0]);
  if (plan.direction !== 'buy' || valid) return plan;
  const notes = Array.isArray(plan.notes) ? [...(plan.notes as unknown[])] : [];
  notes.push('Levels invalid for a long (need stop < entry < target) - downgraded to watch, no plan.');
  // Never size an invalid long: zero the sizing so nothing downstream shows a share count.
  return {
    ...plan,
    status: 'watch',
    original_status: plan.status ?? null,
    invalid_levels: true,
    quantity: null,
    position_value: null,
    risk_amount: null,
    sizing_capped_by: null,
    notes,
  };
}

/** Invalid-geometry longs (entry = stop = target, stop >= entry) are dropped from the setups list. */
export function isDisplayableSetupPlan(plan: Record<string, unknown>): boolean {
  return plan.invalid_levels !== true;
}

/** A setups row is a plan of some kind plus the ticker verdict that governs it. */
export interface SetupRow {
  stale: boolean;
  score: number | null;
  plan: Record<string, unknown>;
  buy_signal: DailyBuySignal | null;
}

/** A row worth acting on: the whole ticker reads BUY, on a fresh analysis. */
export function isActionableSetup(row: SetupRow): boolean {
  return row.buy_signal?.verdict === 'BUY' && !row.stale;
}

/** A single strategy's plan is an actionable long - informative, but not a buy signal. */
export function hasActionableBuyPlan(row: SetupRow): boolean {
  return row.plan.status === 'actionable' && isValidLongPlan(row.plan) && !row.stale;
}

/** Sort weight: consolidated buys first, then by verdict, plan status and strategy score. */
export function rankSetup(row: SetupRow): number {
  const verdictWeight = (SETUP_VERDICT_RANK[String(row.buy_signal?.verdict ?? '')] ?? 0) * 1000;
  const planWeight = row.plan.status === 'actionable' && isValidLongPlan(row.plan) ? 200 : 0;
  const score = Number(row.score ?? 0);
  return (isActionableSetup(row) ? 10000 : 0) + verdictWeight + planWeight + score * 100;
}
