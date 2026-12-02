import * as cheerio from 'cheerio';
import { fetchText, formatDate, type OhlcvRow } from './utils.js';
import { fetchDseMarketSummary } from './dse-api.js';

/**
 * Rolling ~30-trading-day table (GET), server-rendered on the new DSE site.
 * The old dsebd.org pages (recent_market_information*.php) now return 410 Gone
 * ("This page belonged to the old DSE website and has been retired").
 */
export const DSE_INDEX_RECENT_URL = 'https://www.dse.com.bd/recent-market-information';
/** @deprecated Old dsebd.org POST archive — retired (HTTP 410). Kept for reference only. */
export const DSE_INDEX_ARCHIVE_URL = 'https://www.dsebd.org/recent_market_information_more.php';

export const DSE_INDEX_SYMBOLS = ['DSEX', 'DSES', 'DS30'] as const;
export type DseIndexSymbol = (typeof DSE_INDEX_SYMBOLS)[number];

function parseDdMmYyyy(s: string): string | null {
  const t = s.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (iso) return t; // new dse.com.bd site: YYYY-MM-DD
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(t);
  if (!m) return null;
  return `${m[3]}-${m[2]}-${m[1]}`;
}

/** Column positions resolved from the header row (expanding colSpan). */
function indexColumns($: cheerio.CheerioAPI): { volume: number; DSEX: number; DSES: number; DS30: number } {
  const fallback = { volume: 2, DSEX: 5, DSES: 6, DS30: 7 }; // old dsebd.org layout
  const head = $('tr').first();
  const labels: string[] = [];
  head.find('th,td').each((_, c) => {
    const label = $(c).text().replace(/\s+/g, ' ').trim();
    const span = Number($(c).attr('colspan') ?? $(c).attr('colSpan') ?? 1) || 1;
    for (let i = 0; i < span; i++) labels.push(label);
  });
  const find = (re: RegExp) => labels.findIndex((l) => re.test(l));
  const cols = {
    volume: find(/volume/i),
    DSEX: find(/^DSEX$/i),
    DSES: find(/^DSES$/i),
    DS30: find(/^DS30$/i),
  };
  if (cols.DSEX < 0 || cols.DSES < 0 || cols.DS30 < 0) return fallback;
  if (cols.volume < 0) cols.volume = fallback.volume;
  return cols;
}

function num(s: string): number | null {
  const t = String(s).replace(/,/g, '').trim();
  if (!t || t === '-' || t === '--') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function findIndexHistoryTableHtml(html: string): string | null {
  const $ = cheerio.load(html);
  let foundHtml: string | null = null;
  $('table').each((_, el) => {
    if (foundHtml) return;
    const headers = $(el)
      .find('tr')
      .first()
      .find('th,td')
      .map((__, c) => $(c).text().replace(/\s+/g, ' ').trim())
      .get();
    const joined = headers.join(' | ');
    if (/Date/i.test(joined) && /DSEX/i.test(joined)) {
      foundHtml = $.html(el);
    }
  });
  return foundHtml;
}

/**
 * Parse DSE day-wise index table (Date … DSEX … DSES … DS30 …).
 * Index level only — synthesises flat OHLC from close; volume = market TOTAL_VOLUME.
 */
export function parseDseIndexHistoryHtml(html: string): Record<DseIndexSymbol, OhlcvRow[]> {
  const empty: Record<DseIndexSymbol, OhlcvRow[]> = { DSEX: [], DSES: [], DS30: [] };
  const tableHtml = findIndexHistoryTableHtml(html);
  if (!tableHtml) return empty;

  const $ = cheerio.load(tableHtml);
  const col = indexColumns($);
  const minCells = Math.max(col.DSEX, col.DSES, col.DS30) + 1;
  const series: Record<DseIndexSymbol, OhlcvRow[]> = { DSEX: [], DSES: [], DS30: [] };
  $('tr').slice(1).each((_, tr) => {
    const cells = $(tr)
      .find('td')
      .map((__, c) => $(c).text().replace(/\s+/g, ' ').trim())
      .get();
    if (cells.length < minCells) return;
    const date = parseDdMmYyyy(cells[0] ?? '');
    if (!date) return;
    const volume = num(cells[col.volume] ?? '') ?? 0;
    const push = (key: DseIndexSymbol, close: number | null) => {
      if (close == null) return;
      series[key].push({
        date,
        open: close,
        high: close,
        low: close,
        close,
        volume,
      });
    };
    push('DSEX', num(cells[col.DSEX] ?? ''));
    push('DSES', num(cells[col.DSES] ?? ''));
    push('DS30', num(cells[col.DS30] ?? ''));
  });

  for (const key of DSE_INDEX_SYMBOLS) {
    series[key].sort((a, b) => a.date.localeCompare(b.date));
  }
  return series;
}

/**
 * Fetch DSE index history, trimmed to the last `days` calendar days.
 * The new dse.com.bd page server-renders only a rolling ~30-trading-day window
 * (its date-range picker is client-side), so daily runs top up incrementally.
 */
export async function fetchDseIndexHistory(
  days = 365,
): Promise<Record<DseIndexSymbol, OhlcvRow[]>> {
  const empty: Record<DseIndexSymbol, OhlcvRow[]> = { DSEX: [], DSES: [], DS30: [] };
  const html = await fetchText(DSE_INDEX_RECENT_URL);
  const series = html ? parseDseIndexHistoryHtml(html) : empty;
  // DSEX + DS30 for the full window from the market-summary JSON (self-heals gaps);
  // DSES only exists in the ~30-day HTML table.
  try {
    const summary = await fetchDseMarketSummary(days);
    for (const key of ['DSEX', 'DS30'] as const) {
      const byDate = new Map(series[key].map((r) => [r.date, r] as const));
      for (const r of summary[key]) if (!byDate.has(r.date)) byDate.set(r.date, r);
      series[key] = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
    }
  } catch {
    /* HTML table alone is still usable */
  }
  const cutoff = formatDate(new Date(Date.now() - days * 24 * 60 * 60 * 1000));
  for (const key of DSE_INDEX_SYMBOLS) {
    series[key] = series[key].filter((r) => r.date >= cutoff);
  }
  return series;
}

/** OHLCV for one index symbol (empty if unknown / missing). */
export async function fetchDseIndexOhlcv(
  symbol: string,
  days = 365,
): Promise<OhlcvRow[]> {
  const key = symbol.toUpperCase() as DseIndexSymbol;
  if (!DSE_INDEX_SYMBOLS.includes(key)) return [];
  const all = await fetchDseIndexHistory(days);
  return all[key] ?? [];
}
