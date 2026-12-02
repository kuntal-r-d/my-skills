/**
 * Advisory vs educational output mode (STOCK_BUDDY_ADVISORY_MODE).
 *
 * Default: educational (off) — safe for any shared or public deployment, since only
 * registered research analysts may publish buy/sell calls in Bangladesh.
 * Set STOCK_BUDDY_ADVISORY_MODE=1 (on / true / yes / advisory) in a personal .env to get
 * direct, actionable phrasing for your own portfolio.
 */
export function isAdvisoryMode(): boolean {
  const v = (process.env.STOCK_BUDDY_ADVISORY_MODE ?? '0').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on' || v === 'advisory';
}

export function getDisclaimer(): string {
  if (isAdvisoryMode()) {
    return 'Personal investment analysis. Verify live prices and official disclosures before acting.';
  }
  return 'Educational analysis only. Not financial advice.';
}

export function getBriefingFooterNote(): string {
  if (isAdvisoryMode()) {
    return 'Actionable briefing from your portfolio, watchlist, and stored analysis — confirm levels against live quotes before trading.';
  }
  return 'Conditions and levels only; no instructions to act.';
}

/** When false, briefing and skills may use direct buy/sell/hold phrasing. */
export function shouldStripImperatives(): boolean {
  return !isAdvisoryMode();
}
