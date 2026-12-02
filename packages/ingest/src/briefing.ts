import {
  extractAnalysisScores,
  evaluateTrackedPlans,
  getDefaultAccount,
  getLatestAnalysisSnapshot,
  getLatestMacro,
  getOhlcv,
  getPortfolioPositions,
  listImportantNews,
  listTrackedPlans,
  listTradeSetupRows,
  listWatchlist,
  type Db,
} from '@stock-buddy/db';
import { runSkill } from '@stock-buddy/mcp-server/composites';
import { isValidLongPlan, STALE_BAR_DAYS, type DailyBuySignal } from './buy-signal.js';

/**
 * Real watchlist entry trigger: the consolidated daily buy signal's entry, taken from a
 * strategy trade plan (pivot, box top, spring close, ...). The risk card's buy_zone is
 * derived from the last close (entry = close - 0.25*ATR), so using it flagged every
 * watchlist name as "near entry" every day. AVOID, stale, or geometrically invalid
 * levels give no trigger at all.
 */
export function watchlistEntryTrigger(
  signal: DailyBuySignal | null | undefined,
): { entry: number; stop: number; target: number; verdict: string } | null {
  if (!signal || signal.stale) return null;
  if (signal.verdict !== 'BUY' && signal.verdict !== 'WAIT' && signal.verdict !== 'WATCH') return null;
  const plan = { direction: 'buy', entry: signal.entry, stop_loss: signal.stop, take_profit_1: signal.target };
  if (!isValidLongPlan(plan)) return null;
  return { entry: signal.entry!, stop: signal.stop!, target: signal.target!, verdict: signal.verdict };
}

/** Date of the last bar that actually traded (volume > 0) among recent bars, newest last. */
function lastTradedDate(bars: { tradeDate?: string; volume?: number | null }[]): string | undefined {
  for (let i = bars.length - 1; i >= 0; i--) {
    const b = bars[i]!;
    if (typeof b.volume !== 'number' || b.volume > 0) return b.tradeDate;
  }
  return undefined;
}

function isBarStale(lastDate: string | undefined, asOf: string): boolean {
  return !lastDate || Date.parse(asOf) - Date.parse(String(lastDate).slice(0, 10)) > STALE_BAR_DAYS * 24 * 60 * 60 * 1000;
}

function riskLevels(payload: Record<string, unknown> | undefined) {
  const risk = payload?.risk as Record<string, unknown> | undefined;
  const km = risk?.key_metrics as Record<string, unknown> | undefined;
  return {
    stop: km?.stop_loss as number | undefined,
    target: km?.target as number | undefined,
    entry: (km?.buy_zone_low ?? km?.buy_zone_high) as number | undefined,
  };
}

function assessMacroRegime(
  macroRaw: Record<string, unknown> | undefined,
  asOf: string,
): Record<string, unknown> | undefined {
  if (!macroRaw) return undefined;
  const assessed = runSkill('macro_regime', { macro: macroRaw, as_of: asOf });
  if ('error' in assessed) return undefined;
  const km = assessed.key_metrics as Record<string, unknown> | undefined;
  return {
    rating: assessed.rating,
    risk_multiplier: km?.risk_multiplier,
    score: assessed.score,
    confidence: assessed.confidence,
    reasoning: assessed.reasoning,
    flags: assessed.flags,
  };
}

export async function runDailyBriefing(db: Db): Promise<Record<string, unknown>> {
  const asOf = new Date().toISOString().slice(0, 10);
  const account = await getDefaultAccount(db);
  const macroSnap = await getLatestMacro(db);
  const macroRaw = macroSnap?.payload as Record<string, unknown> | undefined;
  const macroRegime = assessMacroRegime(macroRaw, asOf);

  const positions: Record<string, unknown>[] = [];
  if (account) {
    const rows = await getPortfolioPositions(db, account.id);
    for (const { position, symbol } of rows) {
      const ohlcv = await getOhlcv(db, position.tickerId, { limit: 20 });
      const last = ohlcv[ohlcv.length - 1];
      const snap = await getLatestAnalysisSnapshot(db, position.tickerId);
      const payload = snap?.payload as Record<string, unknown> | undefined;
      const scores = extractAnalysisScores(payload);
      const levels = riskLevels(payload);
      // Suspended / non-trading names (no bar for ~10 trading days) have no meaningful
      // stop or target — don't raise "near stop" alerts for them (e.g. GIB).
      const lastDate = lastTradedDate(ohlcv as { tradeDate?: string; volume?: number | null }[]);
      const stale = isBarStale(lastDate, asOf);
      positions.push({
        ticker: symbol,
        purpose: position.purpose,
        qty: position.qty,
        avg_cost: position.avgCost,
        current_price: last?.close,
        stop_level: stale ? undefined : (position.stopLevel ?? levels.stop),
        target_level: stale ? undefined : (position.targetLevel ?? levels.target),
        ...(stale ? { stale_price: true, last_bar_date: lastDate ?? null } : {}),
        sector: position.sector,
        investment_rating: scores.investment_rating,
        momentum_rating: scores.momentum_rating,
        investment_score: scores.investment_score,
        momentum_score: scores.momentum_score,
        risk_rating: scores.risk_rating,
      });
    }
  }

  const watchRows = await listWatchlist(db);
  const watch: Record<string, unknown>[] = [];
  for (const w of watchRows) {
    const ohlcv = await getOhlcv(db, w.tickerId, { limit: 20 });
    const last = ohlcv[ohlcv.length - 1];
    const snap = await getLatestAnalysisSnapshot(db, w.tickerId);
    const payload = snap?.payload as Record<string, unknown> | undefined;
    const scores = extractAnalysisScores(payload);
    const lastDate = lastTradedDate(ohlcv as { tradeDate?: string; volume?: number | null }[]);
    const stale = isBarStale(lastDate, asOf);
    const trigger = stale ? null : watchlistEntryTrigger(payload?.daily_buy_signal as DailyBuySignal | undefined);
    watch.push({
      ticker: w.symbol,
      purpose: w.purpose,
      sector: w.sector,
      current_price: last?.close,
      entry_level: trigger?.entry,
      ...(trigger ? { stop_level: trigger.stop, target_level: trigger.target } : {}),
      ...(stale ? { stale_price: true, last_bar_date: lastDate ?? null } : {}),
      signal: trigger ? trigger.verdict.toLowerCase() : (scores.investment_rating ?? scores.momentum_rating),
      investment_rating: scores.investment_rating,
      momentum_rating: scores.momentum_rating,
      investment_score: scores.investment_score,
      momentum_score: scores.momentum_score,
    });
  }

  const newsRows = await listImportantNews(db, 15, 7);
  const overnightNews = newsRows.map((n) => ({
    date: n.publishedDate,
    headline: n.headline,
    ticker: n.symbol,
    source: n.source,
    importance: n.importance,
  }));

  const tradeSetups = await collectTradeSetups(db);
  const journalAlerts = await collectJournalAlerts(db, asOf);

  return runSkill('daily_briefing', {
    as_of: asOf,
    user: account?.label,
    macro_regime: macroRegime,
    portfolio: { positions },
    watchlist: watch,
    overnight_news: overnightNews,
    calendar: [],
    trade_setups: tradeSetups,
    journal_alerts: journalAlerts,
  });
}

/** Fresh actionable buy plans from the latest analysis snapshots (max 7 days old). */
async function collectTradeSetups(db: Db): Promise<Record<string, unknown>[]> {
  const rows = await listTradeSetupRows(db);
  const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
  const setups: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (!row.strategiesJson) continue;
    const createdMs = row.createdAt instanceof Date ? row.createdAt.getTime() : Number(row.createdAt);
    if (Number.isFinite(createdMs) && createdMs < cutoff) continue;
    let strategies: Record<string, Record<string, unknown>>;
    try {
      strategies = JSON.parse(row.strategiesJson);
    } catch {
      continue;
    }
    for (const [key, strat] of Object.entries(strategies)) {
      const km = strat?.key_metrics as Record<string, unknown> | undefined;
      const plan = km?.trade_plan as Record<string, unknown> | null | undefined;
      // Long plans only, with stop < entry < target; skip suspended names (no bar for > 14 days).
      if (!plan || plan.status !== 'actionable' || !isValidLongPlan(plan as never)) continue;
      if (isBarStale(row.lastTradeDate as string | undefined, new Date().toISOString().slice(0, 10))) continue;
      setups.push({
        ticker: row.symbol,
        strategy: key,
        status: plan.status,
        direction: plan.direction,
        entry: plan.entry,
        stop_loss: plan.stop_loss,
        take_profit_1: plan.take_profit_1,
        quantity: plan.quantity,
        rating: strat.rating,
      });
    }
  }
  return setups.slice(0, 15);
}

/** Tracked-plan status changes in the last 3 days (fills, stops, targets). */
async function collectJournalAlerts(db: Db, asOf: string): Promise<Record<string, unknown>[]> {
  await evaluateTrackedPlans(db);
  const plans = await listTrackedPlans(db);
  const since = new Date(new Date(asOf).getTime() - 3 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const alerts: Record<string, unknown>[] = [];
  for (const p of plans) {
    if (p.closedDate && p.closedDate >= since) {
      alerts.push({
        ticker: p.symbol,
        strategy: p.strategy,
        event: p.status === 'stopped' ? 'stopped out' : `hit ${p.status}`,
        price: p.closedPrice,
        r_multiple: p.rMultiple,
      });
    } else if (p.filledDate && p.filledDate >= since && p.status === 'open') {
      alerts.push({ ticker: p.symbol, strategy: p.strategy, event: 'entry filled', price: p.filledPrice });
    }
  }
  return alerts;
}
