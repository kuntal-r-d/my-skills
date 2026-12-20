/**
 * Holdings: mutual-fund SIPs, lump sums, shares and deposits, each with its
 * dated cash flows and a position (units, price, value as of a date).
 *
 * Every amount is integer minor units. XIRR and gain are derived on read,
 * never stored.
 */

import { sumMinor, toMinor, unitsTimesPrice, type Minor } from './money.js';
import { xirr } from './xirr.js';

export type HoldingKind = 'sip' | 'lump-sum' | 'share' | 'deposit';
export type CashFlowKind = 'deposit' | 'dividend' | 'withdrawal';
export type HoldingStatus = 'confirmed' | 'unconfirmed';
export type PositionSource = 'statement' | 'manual' | 'cost';

export interface CashFlow {
  date: string;
  /** Always positive; the kind says which way the money moved. */
  amountMinor: Minor;
  kind: CashFlowKind;
  /** A dividend that bought more units instead of being paid out. */
  reinvested?: boolean;
}

export interface Position {
  asOf: string;
  units: number | null;
  /** Price (NAV) per unit in minor units. */
  priceMinor: Minor | null;
  valueMinor: Minor;
  /** Uninvested cash held inside the holding (for example a SIP remainder). */
  cashMinor: Minor;
  source: PositionSource;
}

export interface ExitLoad {
  ratePct: number;
  windowMonths: number;
  note: string;
}

export interface IndicativePrice {
  priceMinor: Minor;
  units: number;
  note: string;
}

export interface Holding {
  id: string;
  name: string;
  manager: string;
  kind: HoldingKind;
  status: HoldingStatus;
  cashFlows: CashFlow[];
  position: Position | null;
  exitLoad: ExitLoad | null;
  indicative: IndicativePrice | null;
}

export interface HoldingSummary {
  id: string;
  name: string;
  manager: string;
  kind: HoldingKind;
  status: HoldingStatus;
  investedMinor: Minor;
  valueMinor: Minor | null;
  cashMinor: Minor;
  valueSource: PositionSource | null;
  valueAsOf: string | null;
  gainMinor: Minor | null;
  /** Gain over money invested, as a percentage; null when not measurable. */
  gainPct: number | null;
  /** Annual rate as a percentage; null when it cannot be computed. */
  xirrPct: number | null;
  units: number | null;
  priceMinor: Minor | null;
  /** First date the holding can be sold with no exit load, when one applies. */
  exitLoadFreeFrom: string | null;
  exitLoad: ExitLoad | null;
  indicative: IndicativePrice | null;
  cashFlows: CashFlow[];
}

export interface HoldingsTotals {
  investedMinor: Minor;
  valueMinor: Minor;
  gainMinor: Minor;
  gainPct: number | null;
  xirrPct: number | null;
  unconfirmedCount: number;
}

/** Add calendar days to a YYYY-MM-DD date. */
export function addDays(date: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new Error(`not a calendar date: "${date}"`);
  const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days));
  return d.toISOString().slice(0, 10);
}

/**
 * First day a purchase can be sold with no exit load: the day after the
 * purchase date plus the window. A 1-month load on 2026-12-20 is free from
 * 2027-01-21.
 */
export function exitLoadFreeFrom(purchaseDate: string, windowMonths: number): string {
  return addDays(addMonths(purchaseDate, windowMonths), 1);
}

/** Add calendar months to a YYYY-MM-DD date, clamping to the month's last day. */
export function addMonths(date: string, months: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new Error(`not a calendar date: "${date}"`);
  const year = Number(match[1]);
  const month = Number(match[2]) - 1 + months;
  const day = Number(match[3]);
  const targetYear = year + Math.floor(month / 12);
  const targetMonth = ((month % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const d = new Date(Date.UTC(targetYear, targetMonth, Math.min(day, lastDay)));
  return d.toISOString().slice(0, 10);
}

function investedOf(h: Holding): Minor {
  return sumMinor(h.cashFlows.filter((f) => f.kind === 'deposit').map((f) => f.amountMinor));
}

/** Money that left the holding to the investor: withdrawals and paid-out dividends. */
function returnedOf(h: Holding): Minor {
  return sumMinor(
    h.cashFlows
      .filter((f) => f.kind === 'withdrawal' || (f.kind === 'dividend' && !f.reinvested))
      .map((f) => f.amountMinor),
  );
}

function lastDepositDate(h: Holding): string | null {
  const dates = h.cashFlows.filter((f) => f.kind === 'deposit').map((f) => f.date).sort();
  return dates.length ? dates[dates.length - 1] : null;
}

/**
 * External cash flows from the investor's side, plus the terminal value.
 * Reinvested dividends stay inside the holding and are not flows.
 */
export function holdingFlows(h: Holding): { date: string; amount: number }[] {
  const flows: { date: string; amount: number }[] = [];
  for (const f of h.cashFlows) {
    if (f.kind === 'deposit') flows.push({ date: f.date, amount: -f.amountMinor });
    else if (f.kind === 'withdrawal') flows.push({ date: f.date, amount: f.amountMinor });
    else if (!f.reinvested) flows.push({ date: f.date, amount: f.amountMinor });
  }
  if (h.position && h.position.source !== 'cost') {
    flows.push({ date: h.position.asOf, amount: h.position.valueMinor + h.position.cashMinor });
  }
  return flows;
}

function pct(numerator: number, denominator: number): number | null {
  if (denominator === 0) return null;
  return (numerator / denominator) * 100;
}

export function summarizeHolding(h: Holding): HoldingSummary {
  const investedMinor = investedOf(h);
  const measured = h.position !== null && h.position.source !== 'cost';
  const valueMinor = h.position ? h.position.valueMinor : null;
  const cashMinor = h.position ? h.position.cashMinor : 0;
  const gainMinor = measured && valueMinor !== null
    ? valueMinor + cashMinor + returnedOf(h) - investedMinor
    : null;
  const rate = measured ? xirr(holdingFlows(h)) : null;
  const purchase = lastDepositDate(h);
  const freeFrom = h.exitLoad && purchase ? exitLoadFreeFrom(purchase, h.exitLoad.windowMonths) : null;
  return {
    id: h.id,
    name: h.name,
    manager: h.manager,
    kind: h.kind,
    status: h.status,
    investedMinor,
    valueMinor,
    cashMinor,
    valueSource: h.position ? h.position.source : null,
    valueAsOf: h.position ? h.position.asOf : null,
    gainMinor,
    gainPct: gainMinor === null ? null : pct(gainMinor, investedMinor),
    xirrPct: rate === null ? null : rate * 100,
    units: h.position ? h.position.units : null,
    priceMinor: h.position ? h.position.priceMinor : null,
    exitLoadFreeFrom: freeFrom,
    exitLoad: h.exitLoad,
    indicative: h.indicative,
    cashFlows: [...h.cashFlows].sort((a, b) => a.date.localeCompare(b.date)),
  };
}

export function summarizeHoldings(holdings: readonly Holding[]): {
  holdings: HoldingSummary[];
  totals: HoldingsTotals;
} {
  const summaries = holdings.map(summarizeHolding);
  const investedMinor = sumMinor(summaries.map((s) => s.investedMinor));
  const valueMinor = sumMinor(summaries.map((s) => (s.valueMinor ?? s.investedMinor) + s.cashMinor));
  const returned = sumMinor(holdings.map(returnedOf));
  const gainMinor = valueMinor + returned - investedMinor;
  const allMeasured = summaries.length > 0 && summaries.every((s) => s.valueSource !== null && s.valueSource !== 'cost');
  const portfolioRate = allMeasured ? xirr(holdings.flatMap(holdingFlows)) : null;
  return {
    holdings: summaries,
    totals: {
      investedMinor,
      valueMinor,
      gainMinor,
      gainPct: pct(gainMinor, investedMinor),
      xirrPct: portfolioRate === null ? null : portfolioRate * 100,
      unconfirmedCount: summaries.filter((s) => s.status === 'unconfirmed').length,
    },
  };
}

export interface ConfirmInput {
  units: number;
  priceMinor: Minor;
  asOf: string;
}

/** Record confirmed units and price; the value becomes units times price. */
export function confirmHolding(h: Holding, input: ConfirmInput): Holding {
  if (!(Number.isFinite(input.units) && input.units > 0)) {
    throw new Error('units must be a positive number');
  }
  if (!(Number.isSafeInteger(input.priceMinor) && input.priceMinor > 0)) {
    throw new Error('price must be a positive amount');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.asOf)) throw new Error('asOf must be YYYY-MM-DD');
  return {
    ...h,
    status: 'confirmed',
    position: {
      asOf: input.asOf,
      units: input.units,
      priceMinor: input.priceMinor,
      valueMinor: unitsTimesPrice(input.units, input.priceMinor),
      cashMinor: h.position?.cashMinor ?? 0,
      source: 'manual',
    },
  };
}

// ---------------------------------------------------------------------------
// Seed file (the ibud-seed.json layout): amounts in BDT, converted here.
// ---------------------------------------------------------------------------

interface SeedDeposit { date: string; amountBdt: number }
interface SeedDividend { date: string; netBdt: number; reinvested?: boolean }
interface SeedPurchase {
  date: string;
  amountBdt: number;
  priceBdt: number | null;
  units: number | null;
  status?: string;
  indicativeSalePriceBdt?: number | null;
  indicativeUnits?: number | null;
  note?: string;
}
interface SeedHolding {
  id: string;
  fund: string;
  manager?: string;
  kind: HoldingKind;
  deposits?: SeedDeposit[];
  dividends?: SeedDividend[];
  purchases?: SeedPurchase[];
  position?: {
    asOf: string;
    units?: number | null;
    nav?: number | null;
    valueBdt: number;
    cashBalanceBdt?: number | null;
  };
  exitLoad?: string;
}

const KINDS: readonly HoldingKind[] = ['sip', 'lump-sum', 'share', 'deposit'];
const WORD_NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, six: 6, twelve: 12 };

/** Read "1% within one month of purchase" into a rate and a window. */
export function parseExitLoad(text: string): ExitLoad | null {
  const match = /(\d+(?:\.\d+)?)\s*%\s*within\s+(\w+)\s+months?/i.exec(text);
  if (!match) return null;
  const word = match[2].toLowerCase();
  const months = /^\d+$/.test(word) ? Number(word) : WORD_NUMBERS[word];
  if (!months) return null;
  return { ratePct: Number(match[1]), windowMonths: months, note: text };
}

export function holdingsFromSeed(seed: unknown): Holding[] {
  if (!seed || typeof seed !== 'object' || !Array.isArray((seed as { holdings?: unknown }).holdings)) {
    throw new Error('seed has no "holdings" array');
  }
  return (seed as { holdings: SeedHolding[] }).holdings.map((s) => {
    if (!s.id || !s.fund) throw new Error('seed holding needs "id" and "fund"');
    if (!KINDS.includes(s.kind)) throw new Error(`seed holding ${s.id}: unknown kind "${String(s.kind)}"`);
    const cashFlows: CashFlow[] = [];
    for (const d of s.deposits ?? []) {
      cashFlows.push({ date: d.date, amountMinor: toMinor(d.amountBdt), kind: 'deposit' });
    }
    for (const d of s.dividends ?? []) {
      cashFlows.push({
        date: d.date,
        amountMinor: toMinor(d.netBdt),
        kind: 'dividend',
        reinvested: d.reinvested !== false,
      });
    }
    let position: Position | null = null;
    let status: HoldingStatus = 'confirmed';
    let indicative: IndicativePrice | null = null;
    for (const p of s.purchases ?? []) {
      cashFlows.push({ date: p.date, amountMinor: toMinor(p.amountBdt), kind: 'deposit' });
      const confirmed = p.status !== 'unconfirmed' && p.units != null && p.priceBdt != null;
      if (!confirmed) status = 'unconfirmed';
      if (p.indicativeSalePriceBdt != null && p.indicativeUnits != null) {
        indicative = {
          priceMinor: toMinor(p.indicativeSalePriceBdt),
          units: p.indicativeUnits,
          note: p.note ?? '',
        };
      }
      if (confirmed && p.units != null && p.priceBdt != null) {
        const priceMinor = toMinor(p.priceBdt);
        position = {
          asOf: p.date,
          units: p.units,
          priceMinor,
          valueMinor: unitsTimesPrice(p.units, priceMinor),
          cashMinor: 0,
          source: 'manual',
        };
      }
    }
    if (s.position) {
      position = {
        asOf: s.position.asOf,
        units: s.position.units ?? null,
        priceMinor: s.position.nav != null ? toMinor(s.position.nav) : null,
        valueMinor: toMinor(s.position.valueBdt),
        cashMinor: s.position.cashBalanceBdt != null ? toMinor(s.position.cashBalanceBdt) : 0,
        source: 'statement',
      };
    }
    if (!position && status === 'unconfirmed') {
      const lastDate = cashFlows.map((f) => f.date).sort().pop() ?? '';
      const invested = sumMinor(cashFlows.filter((f) => f.kind === 'deposit').map((f) => f.amountMinor));
      position = { asOf: lastDate, units: null, priceMinor: null, valueMinor: invested, cashMinor: 0, source: 'cost' };
    }
    return {
      id: s.id,
      name: s.fund,
      manager: s.manager ?? '',
      kind: s.kind,
      status,
      cashFlows,
      position,
      exitLoad: s.exitLoad ? parseExitLoad(s.exitLoad) : null,
      indicative,
    };
  });
}
