import { describe, expect, it } from 'vitest';
import { paperScoreboard, simulatePlanOutcome, type ScoreboardPlan } from '../packages/db/src/plan-eval.js';

const base = { signalDate: '2026-12-01', paper: true } as const;

describe('paper-trade scoreboard', () => {
  const plans: ScoreboardPlan[] = [
    { ...base, id: 1, symbol: 'WIN', strategy: 'livermore_pivot', status: 'target1', entry: 10, stopLoss: 9, takeProfit1: 12, riskPerShare: 1, quantity: 100, filledDate: '2026-12-02', filledPrice: 10, closedDate: '2026-12-06', closedPrice: 12, rMultiple: 2 },
    { ...base, id: 2, symbol: 'LOSS', strategy: 'livermore_pivot', status: 'stopped', entry: 20, stopLoss: 19, takeProfit1: 22, riskPerShare: 1, quantity: 50, filledDate: '2026-12-02', filledPrice: 20, closedDate: '2026-12-03', closedPrice: 19, rMultiple: -1 },
    { ...base, id: 3, symbol: 'OPEN', strategy: 'failure_test_reversal', status: 'open', entry: 30, stopLoss: 28, takeProfit1: 34, riskPerShare: 2, quantity: 10, filledDate: '2026-12-02', filledPrice: 30 },
    { ...base, id: 4, symbol: 'PEND', strategy: 'livermore_pivot', status: 'pending', entry: 40, stopLoss: 38, takeProfit1: 44, riskPerShare: 2, quantity: 5 },
    { ...base, id: 5, symbol: 'REAL', strategy: 'livermore_pivot', status: 'stopped', paper: false, entry: 5, stopLoss: 4, takeProfit1: 7, quantity: 1, filledPrice: 5, closedPrice: 4, rMultiple: -1 },
  ];
  const marks = new Map([
    ['OPEN', { close: 31, date: '2026-12-04' }],
    ['PEND', { close: 39.5, date: '2026-12-04' }],
  ]);

  it('computes win rate, avg R, realized and unrealized P&L over paper trades only', () => {
    const b = paperScoreboard(plans, marks, { paperOnly: true });
    expect(b.totals).toMatchObject({ tracked: 4, pending: 1, open: 1, closed: 2, wins: 1, losses: 1, win_rate: 50, avg_r: 0.5, total_r: 1, realized_pnl_bdt: 150, open_unrealized_r: 0.5, open_unrealized_pnl_bdt: 10 });
    expect(b.by_strategy.livermore_pivot).toMatchObject({ closed: 2, pending: 1, win_rate: 50, avg_r: 0.5 });
    const open = b.trades.find((t) => t.symbol === 'OPEN')!;
    expect(open).toMatchObject({ r_multiple: 0.5, pnl_bdt: 10, days_held: 2, exit_or_mark: 31 });
    expect(b.trades.find((t) => t.symbol === 'WIN')!.days_held).toBe(4);
  });

  it('filters by signal date', () => {
    expect(paperScoreboard(plans, marks, { since: '2026-12-02' }).totals.tracked).toBe(0);
  });

  it('has no win rate before anything closes', () => {
    const b = paperScoreboard([plans[3]!], marks);
    expect(b.totals.win_rate).toBeNull();
    expect(b.totals.avg_r).toBeNull();
  });

  it('end to end: a pending buy-stop fills on the next bar then hits target, scored as +2R', () => {
    const plan = { direction: 'buy', entryType: 'stop', entry: 11.8, stopLoss: 10.8, takeProfit1: 13.8, riskPerShare: 1 };
    const out = simulatePlanOutcome(plan, [
      { tradeDate: '2026-12-02', open: 11.7, high: 11.9, low: 11.6, close: 11.85 },
      { tradeDate: '2026-12-03', open: 12, high: 13.9, low: 11.9, close: 13.5 },
    ]);
    expect(out).toMatchObject({ status: 'target1', filledPrice: 11.8, closedPrice: 13.8, rMultiple: 2 });
    const b = paperScoreboard([{ ...base, symbol: 'DHAKABANK', strategy: 'livermore_pivot', quantity: 4638, takeProfit1: 13.8, stopLoss: 10.8, entry: 11.8, riskPerShare: 1, ...out } as ScoreboardPlan], new Map());
    expect(b.totals).toMatchObject({ closed: 1, wins: 1, win_rate: 100, avg_r: 2, realized_pnl_bdt: 9276 });
  });
});
