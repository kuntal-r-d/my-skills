import { describe, expect, it } from 'vitest';
import { parseDseDayEndRows, parseDseLiveNews, parseDseDisplayDate } from './dse-api.js';

describe('dse.com.bd JSON feeds', () => {
  it('parseDseDayEndRows maps day-end rows to OHLCV (exact code, sorted, zero-OHL → close)', () => {
    const rows = parseDseDayEndRows(
      [
        { date: '2026-11-25', tradingCode: 'GP', ltp: 225.4, high: 227.3, low: 225.3, openp: 226.6, closep: 225.4, ycp: 226.4, volume: 176365 },
        { date: '2026-11-24', tradingCode: 'GP', ltp: 226.4, high: 227.1, low: 226.3, openp: 226.8, closep: 226.4, volume: 91801 },
        { date: '2026-11-25', tradingCode: 'GPHISPAT', closep: 30, high: 31, low: 29, openp: 30, volume: 1 },
        { date: '2026-06-24', tradingCode: 'GP', closep: 1.7, high: 0, low: 0, openp: 0, volume: 0 },
      ],
      'gp',
    );
    expect(rows.map((r) => r.date)).toEqual(['2026-06-24', '2026-11-24', '2026-11-25']);
    expect(rows[2]).toEqual({ date: '2026-11-25', open: 226.6, high: 227.3, low: 225.3, close: 225.4, volume: 176365 });
    expect(rows[0]).toMatchObject({ open: 1.7, high: 1.7, low: 1.7, close: 1.7 });
  });

  it('parseDseLiveNews filters by criteria, strips code prefix, dedupes', () => {
    const raw = [
      { id: 'psi-1', code: 'BDTHAIFOOD', type: 'Price sensitive', date: '25 Nov 2026', summary: 'BDTHAIFOOD: Emphasis of Matter', filedAt: '2026-11-25' },
      { id: 'psi-2', code: 'SHASHADNIM', type: 'AGM notice', date: '25 Nov 2026', summary: 'SHASHADNIM: Change of AGM venue' },
      { id: 'psi-3', code: 'SHASHADNIM', type: 'AGM notice', date: '25 Nov 2026', summary: 'SHASHADNIM: Change of AGM venue' },
    ];
    const all = parseDseLiveNews(raw);
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ date: '2026-11-25', headline: '[BDTHAIFOOD] Emphasis of Matter', category: 'price_sensitive', source: 'dse_psn' });
    expect(all[1]).toMatchObject({ headline: '[SHASHADNIM] Change of AGM venue', category: 'corporate' });
    expect(parseDseLiveNews(raw, { criteria: 1 })).toHaveLength(1);
    expect(parseDseLiveNews(raw, { criteria: 2 })).toHaveLength(1);
    expect(parseDseDisplayDate('7 Oct 2026')).toBe('2026-10-07');
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  extractDseCompanyData,
  dseCompanyToFundamentals,
  dseCompanyToShareholding,
  parseDseMarketSummary,
} from './dse-api.js';
import { DSEScraper } from './dse-scraper.js';

const gpHtml = readFileSync(join(import.meta.dirname, '../fixtures/gp-dse-com-bd-company-snippet.html'), 'utf8');

describe('dse.com.bd /company/CODE page', () => {
  it('extracts the company object from split RSC chunks', () => {
    const c = extractDseCompanyData(gpHtml);
    expect(c?.code).toBe('GP');
    expect(c?.sector).toBe('Telecom');
  });

  it('maps to the legacy FundamentalsPayload shape', () => {
    const f = dseCompanyToFundamentals(extractDseCompanyData(gpHtml)!);
    expect(f.price).toBe(225.4);
    expect(f.eps_ttm).toBe(21.9);
    expect(f.pe).toBeCloseTo(10.29, 2);
    expect(f.book_value_per_share).toBe(41.49);
    expect(f.pb).toBeCloseTo(225.4 / 41.49, 4);
    expect(f.dividend_yield).toBeCloseTo(0.0834, 6);
    expect(f.market_cap).toBeCloseTo(305707924980.8, 0);
    expect(f.sector).toBe('Telecom');
    expect((f.eps_history as number[]).at(-1)).toBe(21.9);
  });

  it('maps sharePattern to ShareholdingRow[] month buckets', () => {
    const rows = dseCompanyToShareholding(extractDseCompanyData(gpHtml)!);
    expect(rows).toEqual([
      { month: '2025-12-01', sponsor: 90, govt: 0, institution: 6.63, foreign: 0.8, public: 2.57 },
      { month: '2026-09-01', sponsor: 90, govt: 0, institution: 6.86, foreign: 0.14, public: 3 },
      { month: '2026-10-01', sponsor: 90, govt: 0, institution: 6.86, foreign: 0.11, public: 3.03 },
    ]);
  });

  it('DSEScraper.parseCompanyInfo returns fundamentals + shareholding from the new page', () => {
    const out = new DSEScraper().parseCompanyInfo(gpHtml);
    expect(out.price).toBe(225.4);
    expect((out.shareholding as unknown[]).length).toBe(3);
  });

  it('parseDseMarketSummary yields DSEX + DS30 flat bars', () => {
    const s = parseDseMarketSummary([
      { date: '2026-10-01', dsex: 5400.5, ds30: 2050.1, totalVolume: 100 },
      { date: '2026-09-30', dsex: 5390, ds30: null, totalVolume: 90 },
    ]);
    expect(s.DSEX.map((r) => r.date)).toEqual(['2026-09-30', '2026-10-01']);
    expect(s.DS30).toHaveLength(1);
    expect(s.DSEX[1]).toEqual({ date: '2026-10-01', open: 5400.5, high: 5400.5, low: 5400.5, close: 5400.5, volume: 100 });
  });
});
