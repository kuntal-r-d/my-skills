/**
 * Output mode (STOCK_BUDDY_ADVISORY_MODE).
 *
 * Default: PERSONAL AGENT - direct, actionable calls for the owner's own accounts.
 * Set STOCK_BUDDY_ADVISORY_MODE=0 (off / false / no / educational) only for a shared or public
 * deployment, where conditions-and-levels phrasing without instructions is the safer output.
 */
export function isAdvisoryMode(): boolean {
  const v = (process.env.STOCK_BUDDY_ADVISORY_MODE ?? '1').trim().toLowerCase();
  return !(v === '0' || v === 'false' || v === 'no' || v === 'off' || v === 'educational');
}

export function getDisclaimer(): string {
  if (isAdvisoryMode()) {
    return 'Your agent\'s calls for your own accounts. End-of-day data - confirm live quotes before ordering; stop hits are reviewed together before any sale.';
  }
  return 'Analysis only. Conditions and levels, no instructions to act.';
}

export function getBriefingFooterNote(): string {
  if (isAdvisoryMode()) {
    return 'Actions for today from your portfolio, watchlist, and stored analysis - confirm levels against live quotes before ordering.';
  }
  return 'Conditions and levels only; no instructions to act.';
}

/** When false, briefing and skills use direct buy/sell/hold phrasing. */
export function shouldStripImperatives(): boolean {
  return !isAdvisoryMode();
}
