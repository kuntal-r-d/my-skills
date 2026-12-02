#!/usr/bin/env node
/**
 * Walk-forward backtest of momentum strategy trade plans over historical OHLCV.
 *
 * For each bar (after a warmup window) the strategy screen runs on the data
 * available up to that bar only. When it emits an actionable buy plan and no
 * simulated position is open for that strategy, the plan is taken and resolved
 * against subsequent bars with the same conservative fill model used by the
 * paper-trading journal (stop checked before target, gaps charged against you).
 *
 * Usage:
 *   node scripts/backtest.mjs --symbol ACI
 *   node scripts/backtest.mjs --symbol ACI,BDCOM,ACMELAB --strategy failure-test-reversal
 *   node scripts/backtest.mjs --watchlist            # every watchlist ticker
 *   node scripts/backtest.mjs --symbol ACI --json    # machine-readable output
 */
import { parseArgs } from 'node:util';

const { loadEnv, createDb, closeDb, getTickerBySymbol, getOhlcv, listWatchlist, simulatePlanOutcome } =
  await import('@stock-buddy/db');
const { skills } = await import('@stock-buddy/skills');
const { sanitizeOhlcv } = await import('@stock-buddy/core');

const STRATEGIES = {
  'minervini-sepa': (d) => skills['minervini-sepa'].screen(d),
  'can-slim': (d) => skills['can-slim'].screen(d),
  'darvas-box': (d) => skills['darvas-box'].screen(d),
  'livermore-pivot': (d) => skills['livermore-pivot'].screen(d),
  'failure-test-reversal': (d) => skills['failure-test-reversal'].screen(d),
};

const WARMUP_BARS = 120;

const { values } = parseArgs({
  options: {
    symbol: { type: 'string' },
    strategy: { type: 'string' },
    watchlist: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
  strict: true,
});

if (values.help || (!values.symbol && !values.watchlist)) {
  console.log('Usage: node scripts/backtest.mjs --symbol ACI[,BDCOM] [--strategy failure-test-reversal] [--watchlist] [--json]');
  process.exit(values.help ? 0 : 1);
}

const strategyKeys = values.strategy ? [values.strategy] : Object.keys(STRATEGIES);
for (const k of strategyKeys) {
  if (!STRATEGIES[k]) {
    console.error(`Unknown strategy: ${k}. Choices: ${Object.keys(STRATEGIES).join(', ')}`);
    process.exit(1);
  }
}

loadEnv();
const db = createDb();

let symbols;
if (values.watchlist) {
  const watch = await listWatchlist(db);
  symbols = [...new Set(watch.map((w) => w.symbol))];
} else {
  symbols = values.symbol.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
}

function toEvalBars(rows) {
  return rows.map((r) => ({
    tradeDate: r.tradeDate,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
  }));
}

function toSkillBars(rows) {
  return rows.map((r) => ({
    date: r.tradeDate,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: r.volume ?? 0,
  }));
}

const trades = [];

for (const symbol of symbols) {
  const ticker = await getTickerBySymbol(db, symbol);
  if (!ticker) {
    console.error(`skip ${symbol}: unknown ticker`);
    continue;
  }
  const raw = await getOhlcv(db, ticker.id);
  const { bars: rows, dropped } = sanitizeOhlcv(toSkillBars(raw).map((b, i) => ({ ...b, tradeDate: raw[i].tradeDate })));
  if (dropped) console.error(`${symbol}: dropped ${dropped} corrupt bar(s)`);
  if (rows.length < WARMUP_BARS + 20) {
    console.error(`skip ${symbol}: only ${rows.length} bars (< ${WARMUP_BARS + 20})`);
    continue;
  }
  const skillBars = rows;
  const evalBars = toEvalBars(rows);

  for (const strategy of strategyKeys) {
    const run = STRATEGIES[strategy];
    let openUntil = -1;

    for (let i = WARMUP_BARS; i < rows.length - 1; i++) {
      if (i <= openUntil) continue;
      const result = run({ ticker: symbol, as_of: rows[i].tradeDate, mode: 'momentum', ohlcv: skillBars.slice(0, i + 1) });
      const plan = result?.key_metrics?.trade_plan;
      if (!plan || plan.status !== 'actionable' || plan.direction !== 'buy') continue;

      const future = evalBars.slice(i + 1);
      const outcome = simulatePlanOutcome(
        {
          direction: 'buy',
          entryType: plan.entry_type,
          entry: plan.entry,
          stopLoss: plan.stop_loss,
          takeProfit1: plan.take_profit_1,
          takeProfit2: plan.take_profit_2,
          riskPerShare: plan.risk_per_share,
        },
        future,
      );
      if (outcome.status === 'pending' || outcome.status === 'expired') {
        openUntil = i + 10;
        continue;
      }

      const closedIdx = outcome.closedDate ? future.findIndex((b) => b.tradeDate === outcome.closedDate) : future.length - 1;
      openUntil = i + 1 + (closedIdx === -1 ? future.length : closedIdx);
      trades.push({
        symbol,
        strategy,
        signal_date: rows[i].tradeDate,
        entry: plan.entry,
        stop_loss: plan.stop_loss,
        take_profit_1: plan.take_profit_1,
        status: outcome.status,
        filled_date: outcome.filledDate,
        filled_price: outcome.filledPrice,
        closed_date: outcome.closedDate,
        closed_price: outcome.closedPrice,
        r_multiple: outcome.rMultiple,
      });
    }
  }
}

closeDb(db);

const closed = trades.filter((t) => t.r_multiple != null);
const byStrategy = {};
for (const t of closed) {
  const s = (byStrategy[t.strategy] ??= { trades: 0, wins: 0, totalR: 0, rs: [] });
  s.trades += 1;
  if (t.r_multiple > 0) s.wins += 1;
  s.totalR += t.r_multiple;
  s.rs.push(t.r_multiple);
}
const summary = Object.fromEntries(
  Object.entries(byStrategy).map(([k, s]) => [
    k,
    {
      trades: s.trades,
      win_rate_pct: Math.round((s.wins / s.trades) * 1000) / 10,
      avg_r: Math.round((s.totalR / s.trades) * 100) / 100,
      total_r: Math.round(s.totalR * 100) / 100,
      worst_r: Math.min(...s.rs),
      best_r: Math.max(...s.rs),
    },
  ]),
);

if (values.json) {
  console.log(JSON.stringify({ symbols, summary, trades }, null, 2));
} else {
  console.log(`\nBacktest: ${symbols.join(', ')} — ${closed.length} closed simulated trades (open/unresolved excluded)\n`);
  const pad = (v, n) => String(v ?? '—').padEnd(n);
  console.log(pad('strategy', 26) + pad('trades', 8) + pad('win%', 8) + pad('avgR', 8) + pad('totalR', 9) + pad('worst', 8) + 'best');
  for (const [k, s] of Object.entries(summary)) {
    console.log(pad(k, 26) + pad(s.trades, 8) + pad(s.win_rate_pct, 8) + pad(s.avg_r, 8) + pad(s.total_r, 9) + pad(s.worst_r, 8) + s.best_r);
  }
  if (!closed.length) console.log('No closed trades — strategies produced no actionable buy signals in this window.');
  console.log('\nExpectancy (avgR) > 0 means the rules made money per unit risked on this history. Past bars are not the future — validate with paper trading.');
}
