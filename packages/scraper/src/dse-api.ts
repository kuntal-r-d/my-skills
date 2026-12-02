/**
 * New DSE website (www.dse.com.bd) JSON feeds.
 *
 * The old dsebd.org pages (day_end_archive.php, old_news.php, displayCompany.php, …)
 * now return HTTP 410 "This page belonged to the old DSE website and has been retired".
 * These are the endpoints the new site's own frontend calls:
 *   GET /api/live/data-archive/day-end?from=YYYY-MM-DD&to=YYYY-MM-DD&inst=CODE&page=N  (pageSize 500)
 *   GET /api/live/data-archive/market-summary?from=…&to=…                          (DSEX/DS30 daily)
 *   GET /api/live/news?from=…&to=…[&code=CODE]                                     (PSI + announcements)
 *   GET /api/live/company-disclosures?code=CODE[&cursor=…]                          (per-company news)
 *   GET /api/live/snapshot, /api/live/companies/quotes, /api/live/data-archive/instruments
 */
import { fetchText, formatDate, type OhlcvRow } from './utils.js';
import type { NewsRow } from './news/types.js';
import type { FundamentalsPayload, ShareholdingRow } from './sources.js';

export const DSE_SITE = 'https://www.dse.com.bd';

async function getDseJson<T>(path: string, quiet = false): Promise<T | null> {
  const text = await fetchText(`${DSE_SITE}${path}`, { headers: { Accept: 'application/json' } }, { quiet });
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

const MONTHS: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

/** "25 Nov 2026" | "2026-11-25" → "2026-11-25". */
export function parseDseDisplayDate(raw: string | null | undefined): string | null {
  const s = String(raw ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = /^(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})$/.exec(s);
  if (!m) return null;
  const mm = MONTHS[m[2]!.slice(0, 3).toLowerCase()];
  return mm ? `${m[3]}-${mm}-${m[1]!.padStart(2, '0')}` : null;
}

// ─── Day-end prices ──────────────────────────────────────────────────────────

export interface DseDayEndRow {
  date: string;
  tradingCode: string;
  ltp?: number | null;
  high?: number | null;
  low?: number | null;
  openp?: number | null;
  closep?: number | null;
  ycp?: number | null;
  trade?: number | null;
  value?: number | null;
  volume?: number | null;
}

const pos = (n: unknown): number | null => {
  const v = typeof n === 'number' ? n : Number(n);
  return Number.isFinite(v) && v > 0 ? v : null;
};

/** Map day-end JSON rows to OHLCV (exact trading-code match; no-trade bars use close for O/H/L). */
export function parseDseDayEndRows(rows: DseDayEndRow[], symbol?: string): OhlcvRow[] {
  const sym = symbol?.toUpperCase();
  const byDate = new Map<string, OhlcvRow>();
  for (const r of rows ?? []) {
    const date = String(r?.date ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    if (sym && String(r.tradingCode ?? '').trim().toUpperCase() !== sym) continue;
    const close = pos(r.closep) ?? pos(r.ltp);
    if (close == null) continue;
    const open = pos(r.openp) ?? close;
    const high = pos(r.high) ?? Math.max(open, close);
    const low = pos(r.low) ?? Math.min(open, close);
    const volume = Number(r.volume);
    byDate.set(date, { date, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 });
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** Daily OHLCV for one DSE trading code over the last `days` calendar days. */
export async function fetchDseDayEndOhlcv(ticker: string, days = 365): Promise<OhlcvRow[]> {
  const inst = ticker.toUpperCase();
  const to = formatDate(new Date());
  const from = formatDate(new Date(Date.now() - days * 24 * 60 * 60 * 1000));
  const all: DseDayEndRow[] = [];
  for (let page = 1; page <= 20; page++) {
    const q = new URLSearchParams({ from, to, inst, page: String(page) });
    const res = await getDseJson<{ rows?: DseDayEndRow[]; total?: number; pageSize?: number }>(
      `/api/live/data-archive/day-end?${q.toString()}`,
    );
    const rows = res?.rows ?? [];
    all.push(...rows);
    const pageSize = res?.pageSize ?? 500;
    if (!rows.length || rows.length < pageSize || (res?.total != null && all.length >= res.total)) break;
  }
  return parseDseDayEndRows(all, inst);
}

// ─── News / disclosures ──────────────────────────────────────────────────────

export interface DseLiveNewsRow {
  id: string;
  code?: string;
  name?: string;
  sector?: string;
  type?: string;
  date?: string;
  time?: string;
  summary?: string;
  body?: string;
  filedAt?: string;
}

/** 1 = price-sensitive only, 2 = non-PSI announcements, 3 = all (old_news.php semantics). */
export type DseNewsCriteriaLike = 1 | 2 | 3;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parseDseLiveNews(
  rows: DseLiveNewsRow[],
  opts: { criteria?: DseNewsCriteriaLike; code?: string; sourceId?: string } = {},
): NewsRow[] {
  const criteria = opts.criteria ?? 3;
  const seen = new Set<string>();
  const out: NewsRow[] = [];
  for (const r of rows ?? []) {
    const code = String(r?.code ?? opts.code ?? '').trim().toUpperCase();
    const isPsi = /price\s*sensitive/i.test(String(r?.type ?? ''));
    if (criteria === 1 && !isPsi) continue;
    if (criteria === 2 && isPsi) continue;
    const date =
      parseDseDisplayDate(r?.filedAt) ?? parseDseDisplayDate(r?.date) ?? new Date().toISOString().slice(0, 10);
    let summary = String(r?.summary ?? '').replace(/\s+/g, ' ').trim();
    if (code) summary = summary.replace(new RegExp(`^${escapeRe(code)}\\s*:\\s*`, 'i'), '');
    if (summary.length < 4) continue;
    const headline = code ? `[${code}] ${summary}` : summary;
    const key = `${date}|${headline}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      date,
      headline,
      source: opts.sourceId ?? (isPsi ? 'dse_psn' : 'dse_corporate'),
      category: isPsi ? 'price_sensitive' : 'corporate',
      url: `${DSE_SITE}/company/${encodeURIComponent(code || 'DSE')}#news-${encodeURIComponent(String(r?.id ?? key))}`,
    });
  }
  return out;
}

/** Market-wide DSE news (PSI + corporate announcements) for a date window. */
export async function fetchDseLiveNews(
  opts: { from?: string; to?: string; code?: string; criteria?: DseNewsCriteriaLike; sourceId?: string } = {},
): Promise<NewsRow[]> {
  const to = opts.to ?? formatDate(new Date());
  const from = opts.from ?? formatDate(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));
  const q = new URLSearchParams({ from, to });
  if (opts.code) q.set('code', opts.code.toUpperCase());
  const res = await getDseJson<{ rows?: DseLiveNewsRow[] }>(`/api/live/news?${q.toString()}`);
  return parseDseLiveNews(res?.rows ?? [], opts);
}

/** Per-company disclosures (latest page, ~35 items) — the new site's company news feed. */
export async function fetchDseCompanyDisclosures(symbol: string): Promise<NewsRow[]> {
  const code = symbol.toUpperCase();
  const res = await getDseJson<{ items?: DseLiveNewsRow[] }>(
    `/api/live/company-disclosures?${new URLSearchParams({ code }).toString()}`,
  );
  return parseDseLiveNews(
    (res?.items ?? []).map((i) => ({ ...i, code })),
    { criteria: 3, code, sourceId: 'dse' },
  );
}

// ─── Company page (fundamentals + shareholding) ──────────────────────────────

/** Join + decode the Next.js RSC flight chunks (`self.__next_f.push([1,"…"])`) embedded in a page. */
export function decodeNextFlight(html: string): string {
  const parts: string[] = [];
  const re = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) parts.push(m[1]!);
  if (!parts.length) return '';
  try {
    return JSON.parse(`"${parts.join('')}"`) as string;
  } catch {
    return '';
  }
}

/** Slice one balanced JSON object starting at `start` (string-aware). */
function sliceJsonObject(s: string, start: number): string | null {
  let depth = 0;
  let inStr = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i]!;
    if (inStr) {
      if (c === '\\') i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

export interface DseCompanyData {
  code: string;
  name?: string;
  sector?: string;
  price?: number | null;
  marketCap?: number | null;
  pe?: number | null;
  eps?: number | null;
  dividendYield?: number | null;
  bookValue?: number | null;
  nav?: number | null;
  paidUpCapital?: number | null;
  operationalStatus?: string;
  sharePattern?: { date: string; pattern: Record<string, number | null> }[];
  multiYearFinancials?: { year: number; epsBasic?: number | null; epsContBasicOriginal?: number | null; nav?: number | null }[];
  [key: string]: unknown;
}

/** Extract the company object the new /company/CODE page renders from (RSC payload). */
export function extractDseCompanyData(html: string): DseCompanyData | null {
  const flight = decodeNextFlight(html);
  if (!flight) return null;
  const anchor = flight.indexOf('"paidUpCapital"');
  if (anchor < 0) return null;
  const start = flight.lastIndexOf('{"code":"', anchor);
  if (start < 0) return null;
  const raw = sliceJsonObject(flight, start);
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as DseCompanyData;
    return obj && typeof obj.code === 'string' ? obj : null;
  } catch {
    return null;
  }
}

const finite = (n: unknown): number | undefined => {
  const v = typeof n === 'number' ? n : typeof n === 'string' && n.trim() ? Number(n) : NaN;
  return Number.isFinite(v) ? v : undefined;
};

/** Same FundamentalsPayload shape the old displayCompany.php parser produced. */
export function dseCompanyToFundamentals(c: DseCompanyData): FundamentalsPayload {
  const payload: FundamentalsPayload = {};
  const price = finite(c.price);
  if (price != null && price > 0) payload.price = price;
  const pe = finite(c.pe);
  if (pe != null && pe > 0) payload.pe = pe;
  const mcap = finite(c.marketCap);
  if (mcap != null && mcap > 0) payload.market_cap = mcap; // BDT (old parser: mn × 1e6)
  if (c.sector && typeof c.sector === 'string') payload.sector = c.sector.trim();
  const dy = finite(c.dividendYield);
  if (dy != null) payload.dividend_yield = dy / 100;

  const years = (c.multiYearFinancials ?? [])
    .map((y) => ({ year: Number(y.year), eps: finite(y.epsBasic) ?? finite(y.epsContBasicOriginal), nav: finite(y.nav) }))
    .filter((y) => Number.isFinite(y.year) && y.eps != null)
    .sort((a, b) => a.year - b.year);
  if (years.length) payload.eps_history = years.map((y) => y.eps!);
  const eps = finite(c.eps) ?? years.at(-1)?.eps;
  if (eps != null) payload.eps_ttm = eps;

  const bv =
    finite(c.nav) ?? finite(c.bookValue) ?? [...years].reverse().find((y) => y.nav != null && y.nav !== 0)?.nav;
  if (bv != null && bv !== 0) payload.book_value_per_share = bv;

  if (payload.price && payload.eps_ttm && payload.pe == null && payload.eps_ttm > 0) {
    payload.pe = payload.price / payload.eps_ttm;
  }
  if (payload.price && payload.book_value_per_share && payload.book_value_per_share > 0) {
    payload.pb = payload.price / payload.book_value_per_share;
  }
  return payload;
}

/** "Oct 31, 2026" | "Dec 31, 2025 (year ended)" → "2026-10-01" (month bucket, as before). */
function monthBucket(label: string): string | null {
  const m = /([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})/.exec(label);
  if (m) {
    const mm = MONTHS[m[1]!.slice(0, 3).toLowerCase()];
    if (mm) return `${m[3]}-${mm}-01`;
  }
  const iso = /(\d{4})-(\d{2})-\d{2}/.exec(label);
  return iso ? `${iso[1]}-${iso[2]}-01` : null;
}

/** Same ShareholdingRow[] shape the old parser produced (deduped by month). */
export function dseCompanyToShareholding(c: DseCompanyData): ShareholdingRow[] {
  const seen = new Set<string>();
  const out: ShareholdingRow[] = [];
  for (const sp of c.sharePattern ?? []) {
    const month = monthBucket(String(sp?.date ?? ''));
    if (!month || seen.has(month)) continue;
    const p = sp.pattern ?? {};
    const row: ShareholdingRow = {
      month,
      sponsor: finite(p.sponsor),
      govt: finite(p.government ?? p.govt),
      institution: finite(p.institution),
      foreign: finite(p.foreign),
      public: finite(p.public),
    };
    if (row.sponsor == null && row.institution == null) continue;
    seen.add(month);
    out.push(row);
  }
  return out;
}

export function dseCompanyUrl(code: string): string {
  return `${DSE_SITE}/company/${encodeURIComponent(code.toUpperCase())}`;
}

// ─── Market summary (DSEX / DS30 daily history) ──────────────────────────────

export interface DseMarketSummaryRow {
  date: string;
  dsex?: number | null;
  ds30?: number | null;
  totalVolume?: number | null;
}

/** DSEX + DS30 closes for any date window (DSES is not in this feed). */
export function parseDseMarketSummary(rows: DseMarketSummaryRow[]): { DSEX: OhlcvRow[]; DS30: OhlcvRow[] } {
  const out = { DSEX: [] as OhlcvRow[], DS30: [] as OhlcvRow[] };
  for (const r of rows ?? []) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r?.date ?? ''))) continue;
    const volume = finite(r.totalVolume) ?? 0;
    const add = (key: 'DSEX' | 'DS30', v: unknown) => {
      const close = pos(v);
      if (close != null) out[key].push({ date: r.date, open: close, high: close, low: close, close, volume });
    };
    add('DSEX', r.dsex);
    add('DS30', r.ds30);
  }
  out.DSEX.sort((a, b) => a.date.localeCompare(b.date));
  out.DS30.sort((a, b) => a.date.localeCompare(b.date));
  return out;
}

export async function fetchDseMarketSummary(days = 365): Promise<{ DSEX: OhlcvRow[]; DS30: OhlcvRow[] }> {
  const to = formatDate(new Date());
  const from = formatDate(new Date(Date.now() - days * 24 * 60 * 60 * 1000));
  const res = await getDseJson<{ rows?: DseMarketSummaryRow[] }>(
    `/api/live/data-archive/market-summary?${new URLSearchParams({ from, to }).toString()}`,
  );
  return parseDseMarketSummary(res?.rows ?? []);
}
