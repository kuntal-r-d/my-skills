import { describe, expect, it } from 'vitest';
import { marketRegime } from '../packages/skills/src/momentum-shared/market-regime.js';
import { detectDarvasBox } from '../packages/skills/src/momentum-shared/boxes.js';
import { buildTradePlan, type FailureTestSignal, type SrLevel } from '../packages/skills/src/failure-test-reversal/detect.js';
import { screen as minerviniScreen } from '../packages/skills/src/minervini-sepa/screen.js';
import { screen as darvasScreen } from '../packages/skills/src/darvas-box/screen.js';

function bars(closes: number[], volume = 1_000_000, spread = 2) {
  return closes.map((close, i) => ({
    date: `2025-${String(Math.floor(i / 28) % 12 + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
    open: close - spread / 2,
    high: close + spread,
    low: close - spread,
    close,
    volume,
  }));
}
const line = (n: number, a: number, b: number) => Array.from({ length: n }, (_, i) => a + ((b - a) * i) / (n - 1));

describe('marketRegime (DSEX 50-day SMA rule from the backtest)', () => {
  it('uptrend / downtrend / mixed / null', () => {
    expect(marketRegime(bars(line(120, 5000, 6000)))).toBe('uptrend');
    expect(marketRegime(bars(line(120, 6000, 5000)))).toBe('downtrend');
    // rising SMA but price just dumped below it -> mixed
    expect(marketRegime(bars([...line(119, 5000, 6000), 5000]))).toBe('mixed');
    expect(marketRegime(bars(line(40, 5000, 6000)))).toBeNull();
    expect(marketRegime(undefined)).toBeNull();
  });
});

describe('failure-test reversal long plan', () => {
  const support: SrLevel = { price: 100, kind: 'support', touches: 3, last_touch_index: 50 };
  const resistance: SrLevel = { price: 130, kind: 'resistance', touches: 2, last_touch_index: 40 };
  const sig = (extreme: number, close: number): FailureTestSignal => ({
    direction: 'long', level: support, trigger_index: 99, bars_since_trigger: 0, extreme, trigger_close: close, closed_back_inside: true,
  });

  it('puts the stop 2x ATR below entry and keeps target at 2x the wick risk', () => {
    const plan = buildTradePlan(sig(95, 101), [support, resistance], 2)!;
    // wick stop = 95 - 0.5 = 94.5 -> wick risk 6.5 (6.4% of entry)
    expect(plan.stop_loss).toBeCloseTo(97, 2);
    expect(plan.take_profit_1).toBeCloseTo(114, 2);
    expect(plan.stop_loss).toBeLessThan(plan.entry);
    expect(plan.take_profit_1).toBeGreaterThan(plan.entry);
  });

  it('skips wicks under 3% of entry', () => {
    // wick stop = 99 - 0.5 = 98.5 -> 2.5 / 101 = 2.5%
    expect(buildTradePlan(sig(99, 101), [support, resistance], 2)).toBeNull();
  });
});

describe('darvas box window excludes the current bar', () => {
  it('fires a breakout when today closes above the prior box high on volume', () => {
    const closes = [...line(40, 80, 100), ...Array(30).fill(100), 106];
    const h = closes.map((c) => c + 1);
    const l = closes.map((c) => c - 1);
    const v = closes.map((_, i) => (i === closes.length - 1 ? 3_000_000 : 1_000_000));
    const box = detectDarvasBox(h, l, closes, v)!;
    expect(box.box_high).toBe(101);
    expect(box.breakout).toBe(true);
  });

  it('screen produces an actionable long plan with stop below and target above entry', () => {
    const closes = [...line(200, 60, 100), ...Array(30).fill(100), 104];
    const ohlcv = bars(closes, 1_000_000, 1);
    ohlcv[ohlcv.length - 1]!.volume = 3_000_000;
    const out = darvasScreen({ ticker: 'T', as_of: '2026-06-30', ohlcv });
    const plan = (out.key_metrics as Record<string, any>).trade_plan;
    expect(plan.status).toBe('actionable');
    expect(plan.stop_loss).toBeLessThan(plan.entry);
    expect(plan.take_profit_1).toBeGreaterThan(plan.entry);
  });
});

describe('minervini plan', () => {
  const closes = [...line(230, 50, 100), ...line(29, 100, 98), 101.5];
  const base = () => {
    const ohlcv = bars(closes, 1_000_000, 0.8);
    ohlcv[ohlcv.length - 1]!.volume = 3_000_000;
    return { ticker: 'T', as_of: '2026-06-30', ohlcv, fundamentals: { eps_history: [1, 1.3, 1.7, 2.3] } };
  };
  it('stop is 3x ATR below entry and long plans stay well-formed', () => {
    const out = minerviniScreen({ ...base(), market_index: bars(line(120, 5000, 6000)) });
    const km = out.key_metrics as Record<string, any>;
    const plan = km.trade_plan;
    expect(plan).toBeTruthy();
    expect(plan.status).toBe('actionable');
    expect(plan.entry - plan.stop_loss).toBeCloseTo(3 * km.formulas.atr, 1);
    expect(plan.stop_loss).toBeLessThan(plan.entry);
    expect(plan.take_profit_1).toBeGreaterThan(plan.entry);
  });
  it('no actionable long when DSEX is in a downtrend', () => {
    const out = minerviniScreen({ ...base(), market_index: bars(line(120, 6000, 5000)) });
    const plan = (out.key_metrics as Record<string, any>).trade_plan;
    expect(plan).toBeTruthy();
    expect(plan.status).toBe('watch');
    expect(plan.notes.join(' ')).toContain('downtrend');
  });
});
