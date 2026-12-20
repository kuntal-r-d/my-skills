import { describe, expect, it } from 'vitest';
import { xirr } from './xirr.js';

describe('xirr', () => {
  it('finds 10% for one year of 365 days', () => {
    const rate = xirr([
      { date: '2021-01-01', amount: -1000 },
      { date: '2022-01-01', amount: 1100 },
    ]);
    expect(rate).not.toBeNull();
    expect(rate!).toBeCloseTo(0.1, 9);
  });

  it('uses an actual/365 day count across a leap year', () => {
    const rate = xirr([
      { date: '2020-01-01', amount: -1000 },
      { date: '2021-01-01', amount: 1100 },
    ]);
    expect(rate!).toBeCloseTo(Math.pow(1.1, 365 / 366) - 1, 9);
  });

  it('matches an independent bisection for a monthly plan', () => {
    const flows: { date: string; amount: number }[] = [];
    for (let m = 0; m < 24; m++) {
      const y = 2022 + Math.floor(m / 12);
      const mm = String((m % 12) + 1).padStart(2, '0');
      flows.push({ date: `${y}-${mm}-15`, amount: -2_000_00 });
    }
    flows.push({ date: '2024-01-15', amount: 54_321_00 });
    const rate = xirr(flows)!;
    const day = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86_400_000;
    const t0 = day(flows[0].date);
    const npv = (r: number) => flows.reduce((s, f) => s + f.amount / Math.pow(1 + r, (day(f.date) - t0) / 365), 0);
    expect(Math.abs(npv(rate))).toBeLessThan(1e-3);
    expect(rate).toBeGreaterThan(0.1);
    expect(rate).toBeLessThan(0.15);
  });

  it('handles a loss', () => {
    const rate = xirr([
      { date: '2021-01-01', amount: -1000 },
      { date: '2022-01-01', amount: 800 },
    ]);
    expect(rate!).toBeCloseTo(-0.2, 9);
  });

  it('finds a very large short-horizon rate far from the first guess', () => {
    const rate = xirr([
      { date: '2024-01-01', amount: -100 },
      { date: '2024-02-01', amount: 200 },
    ]);
    expect(rate).not.toBeNull();
    expect(rate! / (Math.pow(2, 365 / 31) - 1)).toBeCloseTo(1, 6);
  });

  it('returns null, not 0, with no sign change', () => {
    expect(xirr([])).toBeNull();
    expect(xirr([{ date: '2024-01-01', amount: -100 }])).toBeNull();
    expect(xirr([
      { date: '2024-01-01', amount: -100 },
      { date: '2024-02-01', amount: -100 },
    ])).toBeNull();
    expect(xirr([
      { date: '2024-01-01', amount: 100 },
      { date: '2024-02-01', amount: 100 },
    ])).toBeNull();
  });

  it('rejects a malformed date', () => {
    expect(() => xirr([
      { date: '2024/01/01', amount: -1 },
      { date: '2024-02-01', amount: 2 },
    ])).toThrow();
  });
});
