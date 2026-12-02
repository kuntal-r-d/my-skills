import * as cheerio from 'cheerio';
import { normalizeDate } from './utils.js';
import type { NewsRow } from './news/types.js';
import { fetchDseLiveNews } from './dse-api.js';

/** DSE old_news.php criteria codes (bdshare-compatible). */
export type DseNewsCriteria = 1 | 2 | 3;

export interface DseNewsFetchOpts {
  criteria?: DseNewsCriteria;
  symbol?: string;
  startDate?: string;
  endDate?: string;
}

/** Parse DSE news archive table (code, headline, date columns). */
export function parseDseNewsArchiveHtml(
  html: string,
  opts: { sourceId?: string; category?: string } = {},
): NewsRow[] {
  const $ = cheerio.load(html);
  const table = $('table.table-news').first().length
    ? $('table.table-news').first()
    : $('table').first();
  const items: NewsRow[] = [];
  const source = opts.sourceId ?? 'dse';
  const category = opts.category ?? 'general';

  table.find('tr').each((_, tr) => {
    const cells = $(tr).find('td');
    if (cells.length < 3) return;

    const code = $(cells[0]).text().trim();
    const headline = $(cells[1]).text().trim().replace(/\s+/g, ' ');
    const dateRaw = $(cells[2]).text().trim();
    if (!headline || headline.length < 8) return;

    const date = normalizeDate(dateRaw) ?? new Date().toISOString().slice(0, 10);
    items.push({
      date,
      headline: code ? `[${code}] ${headline}` : headline,
      source,
      category,
    });
  });

  return items;
}

/**
 * Fetch PSI (1), corporate (2), or all (3) DSE news. old_news.php is retired (HTTP 410);
 * this reads the new www.dse.com.bd /api/live/news feed (default window: last 7 days).
 */
export async function fetchDseNewsArchive(opts: DseNewsFetchOpts = {}): Promise<NewsRow[]> {
  const criteria = opts.criteria ?? 3;
  const sourceId =
    criteria === 1 ? 'dse_psn' : criteria === 2 ? 'dse_corporate' : 'dse_news';
  return fetchDseLiveNews({
    from: opts.startDate,
    to: opts.endDate,
    code: opts.symbol,
    criteria,
    sourceId,
  });
}

export async function fetchDsePriceSensitiveNews(symbol?: string): Promise<NewsRow[]> {
  return fetchDseNewsArchive({ criteria: 1, symbol });
}

export async function fetchDseCorporateNews(symbol?: string): Promise<NewsRow[]> {
  return fetchDseNewsArchive({ criteria: 2, symbol });
}
