import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  addDays,
  addMonths,
  exitLoadFreeFrom,
  confirmHolding,
  holdingsFromSeed,
  parseExitLoad,
  summarizeHolding,
  summarizeHoldings,
  type Holding,
} from './holdings.js';
import { loadHoldings, saveHoldings } from './holdings-file.js';

/** Synthetic seed in the ibud-seed.json layout; every value is invented. */
function syntheticSeed() {
  const deposits = [];
  for (let m = 1; m <= 12; m++) {
    deposits.push({ date: `2024-${String(m).padStart(2, '0')}-10`, amountBdt: 1000 });
  }
  return {
    holdings: [
      {
        id: 'demo-sip',
        fund: 'Demo Balanced Fund',
        manager: 'Demo Asset Management',
        kind: 'sip',
        deposits,
        dividends: [{ date: '2024-07-01', grossBdt: 110, aitBdt: 11, netBdt: 99, reinvested: true }],
        position: { asOf: '2025-01-10', units: 1000, nav: 13.2, valueBdt: 13200, cashBalanceBdt: 4.5 },
      },
      {
        id: 'demo-lump',
        fund: 'Demo Income Fund',
        manager: 'Demo AMC',
        kind: 'lump-sum',
        purchases: [
          {
            date: '2025-03-31',
            amountBdt: 20000,
            priceBdt: null,
            units: null,
            status: 'unconfirmed',
            indicativeSalePriceBdt: 10.25,
            indicativeUnits: 1951,
            note: 'invented',
          },
        ],
        exitLoad: '1% within one month of purchase',
      },
    ],
  };
}

function independentXirr(flows: { date: string; amount: number }[]): number {
  const day = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86_400_000;
  const t0 = day(flows[0].date);
  const npv = (r: number) => flows.reduce((s, f) => s + f.amount / Math.pow(1 + r, (day(f.date) - t0) / 365), 0);
  let lo = -0.9;
  let hi = 5;
  for (let i = 0; i < 300; i++) {
    const mid = (lo + hi) / 2;
    if (npv(mid) > 0) lo = mid;
    else hi = mid;
  }
  return lo;
}

describe('holdings model', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('loads a SIP from the seed layout and derives invested, value, gain and XIRR', () => {
    const [sip] = holdingsFromSeed(syntheticSeed());
    expect(sip.status).toBe('confirmed');
    const s = summarizeHolding(sip);
    expect(s.investedMinor).toBe(1_200_000);
    expect(s.valueMinor).toBe(1_320_000);
    expect(s.cashMinor).toBe(450);
    expect(s.gainMinor).toBe(1_320_000 + 450 - 1_200_000);
    const expected = independentXirr([
      ...sip.cashFlows.filter((f) => f.kind === 'deposit').map((f) => ({ date: f.date, amount: -f.amountMinor })),
      { date: '2025-01-10', amount: 1_320_450 },
    ]);
    expect(s.xirrPct!).toBeCloseTo(expected * 100, 4);
  });

  it('keeps reinvested dividends out of the XIRR flows and out of invested', () => {
    const [sip] = holdingsFromSeed(syntheticSeed());
    const dividend = sip.cashFlows.find((f) => f.kind === 'dividend');
    expect(dividend).toMatchObject({ amountMinor: 9900, reinvested: true });
    const without: Holding = { ...sip, cashFlows: sip.cashFlows.filter((f) => f.kind !== 'dividend') };
    expect(summarizeHolding(sip).xirrPct).toBe(summarizeHolding(without).xirrPct);
  });

  it('marks an unpriced purchase unconfirmed, valued at cost, with no XIRR and the exit-load date', () => {
    const [, lump] = holdingsFromSeed(syntheticSeed());
    expect(lump.status).toBe('unconfirmed');
    const s = summarizeHolding(lump);
    expect(s.valueSource).toBe('cost');
    expect(s.valueMinor).toBe(2_000_000);
    expect(s.gainMinor).toBeNull();
    expect(s.gainPct).toBeNull();
    expect(s.xirrPct).toBeNull();
    expect(s.exitLoadFreeFrom).toBe('2025-05-01');
    expect(s.indicative).toMatchObject({ priceMinor: 1025, units: 1951 });
  });

  it('confirms units and price, and the value then uses the saved price', () => {
    const [, lump] = holdingsFromSeed(syntheticSeed());
    const confirmed = confirmHolding(lump, { units: 1950, priceMinor: 1030, asOf: '2025-04-15' });
    expect(confirmed.status).toBe('confirmed');
    const s = summarizeHolding(confirmed);
    expect(s.valueSource).toBe('manual');
    expect(s.valueMinor).toBe(1950 * 1030);
    expect(s.gainMinor).toBe(1950 * 1030 - 2_000_000);
    expect(s.xirrPct).not.toBeNull();
    expect(() => confirmHolding(lump, { units: 0, priceMinor: 1030, asOf: '2025-04-15' })).toThrow();
    expect(() => confirmHolding(lump, { units: 10, priceMinor: 0, asOf: '2025-04-15' })).toThrow();
  });

  it('returns a null XIRR for a holding with only outflows or no cash flows', () => {
    const base: Holding = {
      id: 'x',
      name: 'X',
      manager: '',
      kind: 'deposit',
      status: 'confirmed',
      cashFlows: [],
      position: null,
      exitLoad: null,
      indicative: null,
    };
    expect(summarizeHolding(base).xirrPct).toBeNull();
    const outflowsOnly: Holding = {
      ...base,
      cashFlows: [
        { date: '2024-01-01', amountMinor: 100, kind: 'deposit' },
        { date: '2024-02-01', amountMinor: 100, kind: 'deposit' },
      ],
    };
    expect(summarizeHolding(outflowsOnly).xirrPct).toBeNull();
    expect(summarizeHolding(outflowsOnly).gainPct).toBeNull();
  });

  it('totals holdings and leaves the portfolio XIRR null while any holding is at cost', () => {
    const holdings = holdingsFromSeed(syntheticSeed());
    const { totals } = summarizeHoldings(holdings);
    expect(totals.investedMinor).toBe(3_200_000);
    expect(totals.valueMinor).toBe(1_320_450 + 2_000_000);
    expect(totals.unconfirmedCount).toBe(1);
    expect(totals.xirrPct).toBeNull();
    const confirmed = [holdings[0], confirmHolding(holdings[1], { units: 1950, priceMinor: 1030, asOf: '2025-04-15' })];
    expect(summarizeHoldings(confirmed).totals.xirrPct).not.toBeNull();
  });

  it('frees an exit load from the day after the purchase date plus the window', () => {
    // A 1-month load on an invented 2031-06-20 purchase is free from 2031-07-21.
    expect(exitLoadFreeFrom('2031-06-20', 1)).toBe('2031-07-21');
    expect(exitLoadFreeFrom('2031-12-20', 1)).toBe('2032-01-21');
    expect(exitLoadFreeFrom('2031-01-31', 1)).toBe('2031-03-01');
    expect(exitLoadFreeFrom('2031-03-15', 3)).toBe('2031-06-16');
    expect(addDays('2032-02-28', 1)).toBe('2032-02-29');
    const [, lump] = holdingsFromSeed({
      holdings: [
        { id: 'a', fund: 'A', kind: 'sip', deposits: [{ date: '2031-01-01', amountBdt: 1 }] },
        {
          id: 'b',
          fund: 'B',
          kind: 'lump-sum',
          purchases: [{ date: '2031-06-20', amountBdt: 100, priceBdt: null, units: null, status: 'unconfirmed' }],
          exitLoad: '1% within one month of purchase',
        },
      ],
    });
    expect(summarizeHolding(lump).exitLoadFreeFrom).toBe('2031-07-21');
  });

  it('reads exit-load text and adds months with end-of-month clamping', () => {
    expect(parseExitLoad('1% within one month of purchase')).toMatchObject({ ratePct: 1, windowMonths: 1 });
    expect(parseExitLoad('0.5 % within 3 months')).toMatchObject({ ratePct: 0.5, windowMonths: 3 });
    expect(parseExitLoad('no load')).toBeNull();
    expect(addMonths('2026-10-20', 1)).toBe('2026-11-20');
    expect(addMonths('2025-01-31', 1)).toBe('2025-02-28');
    expect(addMonths('2024-01-31', 1)).toBe('2024-02-29');
  });

  it('rejects a seed without holdings or with an unknown kind', () => {
    expect(() => holdingsFromSeed({})).toThrow();
    expect(() => holdingsFromSeed({ holdings: [{ id: 'a', fund: 'A', kind: 'crypto' }] })).toThrow();
  });

  it('saves and loads holdings through the local file, and reads a missing file as empty', () => {
    const dir = mkdtempSync(join(tmpdir(), `ibud-holdings-${Math.random().toString(36).slice(2)}-`));
    dirs.push(dir);
    expect(loadHoldings(dir)).toEqual([]);
    const holdings = holdingsFromSeed(syntheticSeed());
    saveHoldings(dir, holdings);
    expect(loadHoldings(dir)).toEqual(holdings);
  });
});
