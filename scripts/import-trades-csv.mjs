#!/usr/bin/env node
/**
 * Import a Trade Summary CSV (exported from the Google Sheet) into closed_trades.
 * Usage:
 *   node scripts/import-trades-csv.mjs <path.csv> [--purpose investment|trading] [--dry-run]
 *
 * Maps the sheet headers (order-independent, punctuation-insensitive):
 *   Trade, Script Name, Entry Date, Strategy, Quantity, Buy Price,
 *   Avg. Cost Price with Commission, Exit Date, Sale Price,
 *   Avg. Sell Price after Commission, Market Context, Comment
 * The derived columns (Total Cost/Sell, % Allocation, Gain/Loss, P/L %, No of Days)
 * are ignored on import and recomputed on read.
 */
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const csvPath = args.find((a) => !a.startsWith('--'));
const purposeArg = args.includes('--purpose') ? args[args.indexOf('--purpose') + 1] : undefined;
const purpose = purposeArg === 'investment' ? 'investment' : 'trading';
const dryRun = args.includes('--dry-run');

if (!csvPath) {
  console.error('Usage: node scripts/import-trades-csv.mjs <path.csv> [--purpose investment|trading] [--dry-run]');
  process.exit(1);
}

/** Minimal RFC-4180-ish CSV parser (handles quotes, embedded commas/newlines). */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQuotes = false;
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\r') { /* skip */ }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

const norm = (h) => h.toLowerCase().replace(/[^a-z0-9]/g, '');
const HEADER_MAP = {
  trade: 'tradeNo',
  scriptname: 'ticker',
  script: 'ticker',
  symbol: 'ticker',
  entrydate: 'entryDate',
  strategy: 'strategy',
  quantity: 'quantity',
  qty: 'quantity',
  buyprice: 'buyPrice',
  avgcostpricewithcommission: 'avgCostWithCommission',
  avgcostwithcommission: 'avgCostWithCommission',
  exitdate: 'exitDate',
  saleprice: 'salePrice',
  avgsellpriceaftercommission: 'avgSellAfterCommission',
  avgsellaftercommission: 'avgSellAfterCommission',
  marketcontext: 'marketContext',
  comment: 'comment',
  purpose: 'purpose',
  book: 'purpose',
};

function toIso(d) {
  const s = String(d).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/); // MM/DD/YYYY
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return null;
}
function num(v) {
  if (v == null) return NaN;
  const s = String(v).replace(/[,%৳$\s]/g, '');
  return s === '' ? NaN : Number(s);
}

const rows = parseCsv(readFileSync(csvPath, 'utf8'));
if (rows.length < 2) {
  console.error('CSV has no data rows.');
  process.exit(2);
}
const header = rows[0].map((h) => HEADER_MAP[norm(h)] ?? null);
const records = [];
const skipped = [];

for (let r = 1; r < rows.length; r++) {
  const obj = {};
  header.forEach((key, i) => {
    if (key) obj[key] = rows[r][i];
  });
  const ticker = (obj.ticker ?? '').trim().toUpperCase();
  const entryDate = toIso(obj.entryDate);
  const exitDate = toIso(obj.exitDate);
  const quantity = num(obj.quantity);
  const buyPrice = num(obj.buyPrice);
  const avgCost = Number.isNaN(num(obj.avgCostWithCommission)) ? buyPrice : num(obj.avgCostWithCommission);
  const salePrice = num(obj.salePrice);
  const avgSell = Number.isNaN(num(obj.avgSellAfterCommission)) ? salePrice : num(obj.avgSellAfterCommission);

  if (!ticker || !entryDate || !exitDate || [quantity, buyPrice, avgCost, salePrice, avgSell].some(Number.isNaN)) {
    skipped.push({ line: r + 1, ticker: ticker || '(blank)', reason: 'missing/invalid required field' });
    continue;
  }
  records.push({
    purpose: obj.purpose === 'investment' || obj.purpose === 'trading' ? obj.purpose : purpose,
    tradeNo: Number.isNaN(num(obj.tradeNo)) ? null : num(obj.tradeNo),
    strategy: (obj.strategy ?? '').trim() || null,
    ticker,
    entryDate,
    exitDate,
    entryQty: quantity,
    exitQty: quantity,
    buyPrice,
    avgCostWithCommission: avgCost,
    salePrice,
    avgSellAfterCommission: avgSell,
    marketContext: (obj.marketContext ?? '').trim() || null,
    comment: (obj.comment ?? '').trim() || null,
  });
}

console.log(`Parsed ${records.length} valid trade row(s); skipped ${skipped.length}.`);
for (const s of skipped) console.log(`  skip line ${s.line} [${s.ticker}]: ${s.reason}`);

if (dryRun) {
  console.log('\n--dry-run: no writes. Sample of first 3 mapped rows:');
  for (const rec of records.slice(0, 3)) console.log('  ', JSON.stringify(rec));
  process.exit(0);
}

const { loadEnv, createDb, closeDb, getDefaultAccount, ensureTicker, recordClosedTrade } =
  await import('@stock-buddy/db');
loadEnv();
const db = createDb();
try {
  const account = await getDefaultAccount(db);
  if (!account) throw new Error('No portfolio account — run npm run db:seed first');
  let n = 0;
  for (const rec of records) {
    const t = await ensureTicker(db, rec.ticker);
    await recordClosedTrade(db, account.id, t.id, rec);
    n++;
  }
  console.log(`\nImported ${n} closed trade(s) into the [${purpose}] journal.`);
} finally {
  await closeDb(db);
}
