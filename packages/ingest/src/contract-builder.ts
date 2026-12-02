import type { Db } from '@stock-buddy/db';
import {
  getClosedTrades,
  getClosedTradesSummary,
  getAccountForPurpose,
  getAllPortfolioPositions,
  deployableCashBdt,
  getFreshness,
  getLatestFundamentals,
  getLatestMacro,
  getNews,
  getOhlcv,
  getPortfolioPositions,
  getShareholding,
  getTickerBySymbol,
} from '@stock-buddy/db';
import { SkillInputSchema, buildClientResearchInstructions, enrichFundamentals, resampleOhlcvTimeframes } from '@stock-buddy/core';

/** Holdings with no traded bar for longer than this are treated as suspended / non-trading. */
export const POSITION_STALE_DAYS = 14;

export interface ContractMeta {
  sources: string[];
  missing: string[];
  freshness: Record<string, string | null>;
}

export interface BuildContractOptions {
  mode?: 'momentum' | 'investment';
  ohlcvDays?: number;
  includePortfolio?: boolean;
}

const SECONDARY_INDEX_SYMBOLS = ['DS30', 'DSES'] as const;

async function loadIndexOhlcv(
  db: Db,
  symbol: string,
  limit: number,
): Promise<{ date: string; open: number; high: number; low: number; close: number; volume: number }[] | null> {
  const idx = await getTickerBySymbol(db, symbol);
  if (!idx) return null;
  const rows = await getOhlcv(db, idx.id, { limit });
  if (!rows.length) return null;
  return rows.map((r) => ({
    date: r.tradeDate,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: r.volume,
  }));
}

export async function buildTickerContract(
  db: Db,
  symbol: string,
  opts: BuildContractOptions = {},
): Promise<Record<string, unknown>> {
  const ticker = await getTickerBySymbol(db, symbol);
  if (!ticker) {
    throw new Error(`Ticker not found: ${symbol}`);
  }

  const asOf = new Date().toISOString().slice(0, 10);
  const ohlcvDays = opts.ohlcvDays ?? 260;
  const sources: string[] = [];
  const missing: string[] = [];

  const ohlcvRows = await getOhlcv(db, ticker.id, { limit: ohlcvDays });
  const ohlcv = ohlcvRows.map((r) => ({
    date: r.tradeDate,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: r.volume,
  }));
  if (ohlcv.length > 0) sources.push('db:ohlcv');
  else missing.push('ohlcv');

  let ohlcv_weekly: ReturnType<typeof resampleOhlcvTimeframes>['ohlcv_weekly'] | undefined;
  let ohlcv_monthly: ReturnType<typeof resampleOhlcvTimeframes>['ohlcv_monthly'] | undefined;
  if (ohlcv.length >= 30) {
    const resampled = resampleOhlcvTimeframes(ohlcv);
    ohlcv_weekly = resampled.ohlcv_weekly;
    ohlcv_monthly = resampled.ohlcv_monthly;
    sources.push('derived:ohlcv_timeframes');
  }

  const indexLimit = Math.max(ohlcvDays, 520);
  const market_index = await loadIndexOhlcv(db, 'DSEX', indexLimit);
  if (market_index?.length) {
    sources.push('db:market_index:DSEX');
  } else {
    missing.push('market_index');
  }

  let market_index_secondary: Awaited<ReturnType<typeof loadIndexOhlcv>> | undefined;
  for (const sym of SECONDARY_INDEX_SYMBOLS) {
    const sec = await loadIndexOhlcv(db, sym, indexLimit);
    if (sec?.length) {
      market_index_secondary = sec;
      sources.push(`db:market_index_secondary:${sym}`);
      break;
    }
  }
  if (!market_index_secondary?.length) missing.push('market_index_secondary');

  const shareRows = await getShareholding(db, ticker.id, 4);
  const shareholding =
    shareRows.length > 0
      ? shareRows.map((r) => ({
          month: String(r.month).slice(0, 7),
          sponsor: r.sponsor ?? undefined,
          govt: r.govt ?? undefined,
          institution: r.institution ?? undefined,
          foreign: r.foreign ?? undefined,
          public: r.public ?? undefined,
        }))
      : undefined;
  if (!shareholding?.length) missing.push('shareholding');
  else sources.push('db:shareholding');

  let fundamentals: Record<string, unknown> | undefined;
  const fundSnap = await getLatestFundamentals(db, ticker.id);
  if (fundSnap) {
    fundamentals = enrichFundamentals({
      fundamentals: fundSnap.payload as Record<string, unknown>,
      shareholding,
      ohlcv,
    });
    sources.push(`db:fundamentals:${fundSnap.source}`);
    sources.push('derived:fundamentals_enrich');
  } else {
    missing.push('fundamentals');
  }

  const macroSnap = await getLatestMacro(db);
  const macro = macroSnap ? (macroSnap.payload as Record<string, unknown>) : undefined;
  if (macro) sources.push('db:macro');
  else missing.push('macro');

  const newsRows = await getNews(db, ticker.id, 7);
  const news =
    newsRows.length > 0
      ? newsRows.map((n) => ({
          date: n.publishedDate,
          headline: n.headline,
          source: n.source ?? undefined,
          category: n.category ?? undefined,
        }))
      : undefined;
  if (!news?.length) missing.push('news');
  else sources.push('db:news');

  let microstructure: Record<string, unknown> | undefined;
  if (ohlcv.length >= 20) {
    const tail = ohlcv.slice(-20);
    const avgDailyValue = tail.reduce((s, b) => s + b.close * b.volume, 0) / tail.length;
    microstructure = {
      circuit_state: 'normal',
      floor_price: null,
      halted: false,
      avg_daily_value_bdt: Math.round(avgDailyValue),
    };
    sources.push('derived:microstructure');
  }

  const contract: Record<string, unknown> = {
    ticker: ticker.symbol,
    as_of: asOf,
    mode: opts.mode ?? 'investment',
    ohlcv,
    ...(ohlcv_weekly ? { ohlcv_weekly } : {}),
    ...(ohlcv_monthly ? { ohlcv_monthly } : {}),
    ...(market_index ? { market_index } : {}),
    ...(market_index_secondary ? { market_index_secondary } : {}),
    ...(fundamentals ? { fundamentals } : {}),
    ...(shareholding ? { shareholding } : {}),
    ...(macro ? { macro } : {}),
    ...(news ? { news } : {}),
    ...(microstructure ? { microstructure } : {}),
  };

  if (opts.includePortfolio) {
    // Per-book risk: a ticker held in the IDLC investment book is sized/heat-checked against IDLC,
    // one held in the BRAC trading book against BRAC; a new candidate goes to the trading book for
    // momentum analysis (daily signals) and the investment book for investment analysis.
    const allHeld = await getAllPortfolioPositions(db);
    const heldIn = (purpose: string) => allHeld.some((h) => h.symbol === ticker.symbol && h.position.purpose === purpose);
    const book: 'investment' | 'trading' = heldIn('investment')
      ? 'investment'
      : heldIn('trading')
        ? 'trading'
        : (opts.mode ?? 'investment') === 'momentum'
          ? 'trading'
          : 'investment';
    const account = await getAccountForPurpose(db, book);
    if (account) {
      const positions = await getPortfolioPositions(db, account.id, book);
      const totalValue = positions.reduce((s, p) => s + p.position.qty * p.position.avgCost, 0);
      const closedTrades = await getClosedTrades(db, account.id, { limit: 200, purpose: book });
      const realized = await getClosedTradesSummary(db, account.id, book);
      // Mark each holding at its latest close and flag suspended / non-trading names
      // (no traded bar for > POSITION_STALE_DAYS) so the risk-manager heat gate can use
      // real stops: risk = (close - stop) x qty.
      const marks = new Map<number, { close: number | null; lastTraded: string | null; stale: boolean }>();
      for (const p of positions) {
        if (marks.has(p.position.tickerId)) continue;
        const markStart = new Date(Date.parse(asOf) - 400 * 86_400_000).toISOString().slice(0, 10);
        const bars = await getOhlcv(db, p.position.tickerId, { start: markStart });
        const last = bars[bars.length - 1];
        const traded = [...bars].reverse().find((b) => Number(b.volume) > 0);
        const lastTraded = traded ? String(traded.tradeDate).slice(0, 10) : null;
        const days = lastTraded ? Math.floor((Date.parse(asOf) - Date.parse(lastTraded)) / 86_400_000) : Infinity;
        marks.set(p.position.tickerId, {
          close: last ? Number(last.close) : null,
          lastTraded,
          stale: days > POSITION_STALE_DAYS,
        });
      }
      contract.portfolio = {
        total_value_bdt: totalValue || account.capitalBdt,
        positions: positions.map((p) => {
          const m = marks.get(p.position.tickerId);
          return {
            ticker: p.symbol,
            qty: p.position.qty,
            price: p.position.avgCost,
            sector: p.position.sector ?? ticker.sector,
            purpose: p.position.purpose,
            salable_qty: p.position.salableQty ?? undefined,
            stop_level: p.position.stopLevel ?? undefined,
            target_level: p.position.targetLevel ?? undefined,
            last_close: m?.close ?? undefined,
            last_trade_date: m?.lastTraded ?? undefined,
            stale: m?.stale ?? false,
          };
        }),
        closed_trades: closedTrades.map((t) => ({
          trade_no: t.tradeNo ?? undefined,
          ticker: t.symbol,
          purpose: t.purpose,
          strategy: t.strategy ?? undefined,
          entry_date: t.entryDate,
          exit_date: t.exitDate,
          quantity: t.entryQty,
          exit_qty: t.exitQty,
          buy_price: t.buyPrice,
          avg_cost_with_commission: t.avgCostWithCommission,
          total_cost_value: t.totalCostValue,
          pct_allocation: t.allocationPct ?? undefined,
          sale_price: t.salePrice,
          avg_sell_after_commission: t.avgSellAfterCommission,
          total_sell_value: t.totalSellValue,
          gain_loss: t.gainLoss,
          pl_pct: t.plPct ?? undefined,
          no_of_days: t.holdingDays ?? undefined,
          market_context: t.marketContext ?? undefined,
          comment: t.comment ?? undefined,
        })),
        realized,
      };
      contract.account = {
        capital_bdt: account.capitalBdt,
        risk_per_trade_pct: account.riskPerTradePct,
        broker: account.brokerLabel ?? undefined,
        book,
        // Buy sizing is capped by cash you can actually deploy (purchasing power minus reserve).
        deployable_cash_bdt: deployableCashBdt(account),
        cash_reserve_bdt: account.cashReserveBdt ?? 0,
      };
      sources.push('db:portfolio');
    } else {
      missing.push('portfolio');
    }
  }

  if (!contract.account) {
    contract.account = {
      capital_bdt: 1_000_000,
      risk_per_trade_pct: 1.0,
    };
    sources.push('derived:account_defaults');
  }

  const freshnessRows = await getFreshness(db, ticker.id);
  const freshness: Record<string, string | null> = {};
  for (const f of freshnessRows) {
    freshness[f.entityType] = f.lastSuccessAt?.toISOString() ?? null;
  }

  contract._meta = {
    sources,
    missing,
    freshness,
    ...(missing.length
      ? {
          research_instructions: buildClientResearchInstructions({
            ticker: ticker.symbol,
            missingFields: missing,
            reason: 'incomplete_contract',
            partialContract: stripMeta(contract),
          }),
        }
      : {}),
  } satisfies ContractMeta & { research_instructions?: unknown };

  return contract;
}

/** Strip _meta before passing to analysis skills. */
export function stripMeta(contract: Record<string, unknown>): Record<string, unknown> {
  const { _meta: _, ...rest } = contract;
  return rest;
}

export function validateContract(contract: Record<string, unknown>): boolean {
  const stripped = stripMeta(contract);
  const result = SkillInputSchema.safeParse(stripped);
  return result.success;
}
