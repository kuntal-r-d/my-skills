/**
 * DSE daily price-change limits (circuit breaker), by reference / previous close.
 * Source: BSEC order BSEC/Surveillance/2020-975/219 (17 Jun 2021), re-affirmed by the
 * 08 Jun 2026 order; on 01 Jul 2026 BSEC handed this power back to the exchanges, and DSE
 * said the same tiers stay in force until its board approves new ones (still in force
 * as of Nov 2026). Applies equally up and down.
 */
export const DSE_CIRCUIT_BREAKER_TIERS: ReadonlyArray<{ upTo: number; pct: number }> = [
  { upTo: 200, pct: 10 },
  { upTo: 500, pct: 8.75 },
  { upTo: 1000, pct: 7.5 },
  { upTo: 2000, pct: 6.25 },
  { upTo: 5000, pct: 5 },
  { upTo: Infinity, pct: 3.75 },
];

/** Daily circuit limit for a reference price, as a fraction (0.1 = 10%). */
export function circuitLimitFraction(referencePrice: number): number {
  const p = Number(referencePrice);
  const tier = DSE_CIRCUIT_BREAKER_TIERS.find((t) => p <= t.upTo) ?? DSE_CIRCUIT_BREAKER_TIERS[DSE_CIRCUIT_BREAKER_TIERS.length - 1]!;
  return tier.pct / 100;
}

/** Default broker commission per side (0.40% — the common standard rate at DSE brokers). */
export const DEFAULT_COMMISSION_RATE = 0.004;

/**
 * Broker commission per side as a fraction. Override with STOCK_BUDDY_COMMISSION_RATE
 * (fraction, e.g. 0.004 = 0.40%; a value >= 0.05 is read as a percent, e.g. 0.4).
 */
export function getCommissionRate(): number {
  const raw = process.env.STOCK_BUDDY_COMMISSION_RATE;
  if (raw == null || raw.trim() === '') return DEFAULT_COMMISSION_RATE;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < 0) return DEFAULT_COMMISSION_RATE;
  return v >= 0.05 ? v / 100 : v;
}

export const DSEConfig = {
  MARKET_OPEN: '10:00',
  MARKET_CLOSE: '14:30',
  PRE_OPEN: '09:30',
  POST_CLOSE: '15:00',

  /** Base (lowest-price) tier only — use circuitLimitFraction(price) for the real, tiered limit. */
  CIRCUIT_BREAKER_LIMITS: {
    daily_upper: 0.1,
    daily_lower: -0.1,
    floor_price: 0.9,
  },
  CIRCUIT_BREAKER_TIERS: DSE_CIRCUIT_BREAKER_TIERS,

  SECTOR_PE_BENCHMARKS: {
    Banking: 8.5,
    'Financial Institutions': 12.0,
    Insurance: 15.0,
    Pharmaceuticals: 22.0,
    Textile: 18.0,
    Telecommunications: 15.0,
    Engineering: 20.0,
    'Food & Allied': 25.0,
    Cement: 16.0,
    'Power & Energy': 14.0,
    IT: 28.0,
    Services: 18.0,
  } as Record<string, number>,

  DSE_METRICS: {
    /** DSE trades in market lot 1 for all listed securities. */
    min_lot_size: 1,
    settlement_days: 2,
    currency: 'BDT',
    tax_on_gain: 0.1,
    /** Per-side broker commission (fraction); configurable via STOCK_BUDDY_COMMISSION_RATE. */
    get commission(): number {
      return getCommissionRate();
    },
  },

  MACRO_BENCHMARKS: {
    gdp_growth: 0.065,
    inflation: 0.06,
    interest_rate: 0.075,
    market_cap_to_gdp: 0.3,
  },

  adaptAnalysis(analysis: Record<string, unknown>, sector?: string): Record<string, unknown> {
    const adapted = { ...analysis };
    adapted.market = 'DSE';
    adapted.currency = DSEConfig.DSE_METRICS.currency;

    if ('pe_ratio' in adapted && sector) {
      const sectorPe = DSEConfig.SECTOR_PE_BENCHMARKS[sector] ?? 15;
      const pe = adapted.pe_ratio as number;
      if (pe < sectorPe * 0.7) {
        adapted.pe_assessment = 'undervalued';
      } else if (pe < sectorPe * 1.3) {
        adapted.pe_assessment = 'fairly_valued';
      } else {
        adapted.pe_assessment = 'overvalued';
      }
      adapted.sector_pe_benchmark = sectorPe;
    }

    if ('price_change_pct' in adapted) {
      const change = adapted.price_change_pct as number;
      const warnings = (adapted.warnings as string[] | undefined) ?? [];
      const refPrice = Number(adapted.previous_close ?? adapted.price ?? adapted.current_price ?? adapted.last_close);
      const limit = Number.isFinite(refPrice) && refPrice > 0 ? circuitLimitFraction(refPrice) : DSEConfig.CIRCUIT_BREAKER_LIMITS.daily_upper;
      const eps = 1e-9;
      if (change >= limit - eps) {
        warnings.push('At upper circuit limit');
      } else if (change <= -limit + eps) {
        warnings.push('At lower circuit limit');
      }
      if (warnings.length) adapted.warnings = warnings;
    }

    adapted.translations = DSEConfig.getBengaliTranslations(adapted);
    return adapted;
  },

  getBengaliTranslations(analysis: Record<string, unknown>): Record<string, string> {
    const translations: Record<string, string> = {
      buy: 'ক্রয় (kroy)',
      sell: 'বিক্রয় (bikroy)',
      hold: 'ধরে রাখা (dhore rakha)',
      bullish: 'ঊর্ধ্বমুখী (urdhomukhi)',
      bearish: 'নিম্নমুখী (nimnomukhi)',
      support: 'সমর্থন (somorthon)',
      resistance: 'প্রতিরোধ (protirodh)',
    };

    if ('recommendation' in analysis) {
      const rec = String(analysis.recommendation).toLowerCase();
      if (rec.includes('buy')) {
        translations.recommendation = 'ক্রয়ের সুপারিশ';
      } else if (rec.includes('sell')) {
        translations.recommendation = 'বিক্রয়ের সুপারিশ';
      } else {
        translations.recommendation = 'ধরে রাখার সুপারিশ';
      }
    }

    return translations;
  },
} as const;
