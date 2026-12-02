import { describe, expect, it } from 'vitest';
import { simulatePlanOutcome, type EvalBar } from '../packages/db/src/plan-eval.js';

function bar(tradeDate: string, open: number, high: number, low: number, close: number): EvalBar {
  return { tradeDate, open, high, low, close };
}

const PLAN = {
  direction: 'buy',
  entry: 100,
  stopLoss: 95,
  takeProfit1: 110,
  takeProfit2: 118,
  riskPerShare: 5,
};

describe('simulatePlanOutcome', () => {
  it('stays pending until entry trades', () => {
    const out = simulatePlanOutcome(PLAN, [bar('2026-07-01', 96, 98, 95.5, 97)]);
    expect(out.status).toBe('pending');
  });

  it('fills at entry then hits target 1', () => {
    const out = simulatePlanOutcome(PLAN, [
      bar('2026-07-01', 99, 101, 98, 100.5),
      bar('2026-07-02', 101, 111, 100, 109),
    ]);
    expect(out.status).toBe('target1');
    expect(out.filledPrice).toBe(100);
    expect(out.filledDate).toBe('2026-07-01');
    expect(out.closedPrice).toBe(110);
    expect(out.rMultiple).toBe(2);
  });

  it('charges gap-up fills against the trade (within the 5% chase cap)', () => {
    const out = simulatePlanOutcome(PLAN, [bar('2026-07-01', 103, 105, 102, 104)]);
    expect(out.status).toBe('open');
    expect(out.filledPrice).toBe(103);
  });

  it('does not chase a stop entry more than 5% above the plan', () => {
    const out = simulatePlanOutcome(PLAN, [bar('2026-07-01', 112, 115, 111, 114)]);
    expect(out.status).toBe('pending');
    expect(out.filledPrice).toBeNull();
  });

  it('fills a limit entry when price trades down to it, at the better open on gaps', () => {
    const plan = { ...PLAN, entryType: 'limit' };
    const noTouch = simulatePlanOutcome(plan, [bar('2026-07-01', 102, 104, 100.5, 103)]);
    expect(noTouch.status).toBe('pending');
    const touch = simulatePlanOutcome(plan, [bar('2026-07-01', 101, 102, 99.5, 100.6)]);
    expect(touch.filledPrice).toBe(100);
    const gapDown = simulatePlanOutcome(plan, [bar('2026-07-01', 98, 101, 97, 100)]);
    expect(gapDown.filledPrice).toBe(98);
  });

  it('stop wins when stop and target hit the same bar', () => {
    const out = simulatePlanOutcome(PLAN, [
      bar('2026-07-01', 100, 100.5, 99, 100),
      bar('2026-07-02', 100, 112, 94, 96),
    ]);
    expect(out.status).toBe('stopped');
    expect(out.closedPrice).toBe(95);
    expect(out.rMultiple).toBe(-1);
  });

  it('exits at the open on a gap below the stop', () => {
    const out = simulatePlanOutcome(PLAN, [
      bar('2026-07-01', 100, 101, 99, 100),
      bar('2026-07-02', 92, 93, 90, 91),
    ]);
    expect(out.status).toBe('stopped');
    expect(out.closedPrice).toBe(92);
    expect(out.rMultiple).toBeLessThan(-1);
  });

  it('takes target 2 when a bar reaches it', () => {
    const out = simulatePlanOutcome(PLAN, [
      bar('2026-07-01', 100, 101, 99, 100),
      bar('2026-07-02', 105, 119, 104, 117),
    ]);
    expect(out.status).toBe('target2');
    expect(out.closedPrice).toBe(118);
    expect(out.rMultiple).toBe(3.6);
  });

  it('expires unfilled plans after the expiry window', () => {
    const bars = Array.from({ length: 12 }, (_, i) => bar(`2026-07-${String(i + 1).padStart(2, '0')}`, 96, 98, 95.5, 97));
    const out = simulatePlanOutcome(PLAN, bars);
    expect(out.status).toBe('expired');
  });

  it('does not simulate sell advisories', () => {
    const out = simulatePlanOutcome({ ...PLAN, direction: 'sell' }, [bar('2026-07-01', 100, 120, 90, 95)]);
    expect(out.status).toBe('pending');
  });
});
