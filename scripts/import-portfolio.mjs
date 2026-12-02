#!/usr/bin/env node
/**
 * Import portfolio + closed-trade journal from JSON into SQLite
 * (portfolio_accounts + portfolio_positions + closed_trades).
 * Usage: node scripts/import-portfolio.mjs [path/to/portfolio.json]
 * See scripts/portfolio-template.json for the full field reference.
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const jsonPath = process.argv[2] ?? join(repoRoot, 'scripts/portfolio-kuntal.json');

const {
  loadEnv,
  createDb,
  closeDb,
  getDefaultAccount,
  ensureTicker,
  replacePortfolioPositionWithFill,
  recordClosedTrade,
  setAccount,
} = await import('@stock-buddy/db');

loadEnv();

const data = JSON.parse(readFileSync(jsonPath, 'utf8'));
const db = createDb();

try {
  let account = await getDefaultAccount(db);
  if (!account) {
    throw new Error('No portfolio account — run npm run db:seed first');
  }

  if (data.account) {
    await setAccount(db, account.id, {
      capitalBdt: data.account.capital_bdt,
      riskPerTradePct: data.account.risk_per_trade_pct,
      label: data.account.label,
      loanBalanceBdt: data.account.loan_balance_bdt,
      purchasingPowerBdt: data.account.purchasing_power_bdt,
    });
    console.log(`Account updated: capital_bdt=${data.account.capital_bdt}`);
  }

  const positions = data.positions ?? [];
  for (const p of positions) {
    const t = await ensureTicker(db, p.ticker, { sector: p.sector });
    const purpose = p.purpose === 'trading' ? 'trading' : 'investment';
    await replacePortfolioPositionWithFill(db, account.id, t.id, {
      qty: p.qty,
      price: p.avg_cost,
      salableQty: p.salable_qty,
      sector: p.sector ?? t.sector ?? undefined,
      stopLevel: p.stop_level,
      targetLevel: p.target_level,
      purpose,
      tradeDate: p.trade_date,
      notes: p.notes ?? 'Imported from portfolio JSON',
    });
    console.log(`  ${p.ticker} [${purpose}]: ${p.qty} @ ${p.avg_cost}`);
  }

  const closedTrades = data.closed_trades ?? [];
  for (const c of closedTrades) {
    const t = await ensureTicker(db, c.ticker, { sector: c.sector });
    const purpose = c.purpose === 'trading' ? 'trading' : 'investment';
    await recordClosedTrade(db, account.id, t.id, {
      purpose,
      tradeNo: c.trade_no ?? null,
      strategy: c.strategy ?? null,
      entryDate: c.entry_date,
      exitDate: c.exit_date,
      entryQty: c.quantity ?? c.entry_qty,
      exitQty: c.exit_qty ?? c.quantity ?? c.entry_qty,
      buyPrice: c.buy_price,
      avgCostWithCommission: c.avg_cost_with_commission ?? c.buy_price,
      salePrice: c.sale_price,
      avgSellAfterCommission: c.avg_sell_after_commission ?? c.sale_price,
      marketContext: c.market_context ?? null,
      comment: c.comment ?? null,
    });
    console.log(`  trade ${c.trade_no ?? '-'} ${c.ticker} [${purpose}]: ${c.entry_date} -> ${c.exit_date}`);
  }

  console.log(
    `\nImported ${positions.length} position(s) and ${closedTrades.length} closed trade(s) from ${jsonPath}`,
  );
} finally {
  await closeDb();
}
