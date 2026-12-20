/**
 * XIRR: the annual rate r at which the dated cash flows have a net present
 * value of zero, with an actual/365 day count.
 *
 * Newton's method from a 10% guess first; when it does not converge inside
 * the valid range, bisection over a bracket that changes sign. Returns null,
 * never 0, when the flows have no sign change or no root can be bracketed.
 */

export interface DatedFlow {
  /** Calendar date, YYYY-MM-DD. */
  date: string;
  /** Signed amount: money paid in is negative, money received is positive. */
  amount: number;
}

const DAY_MS = 86_400_000;
const TOLERANCE = 1e-10;
const MAX_NEWTON = 100;
const MAX_BISECT = 300;
const MIN_RATE = -0.999999;
const MAX_RATE = 1e6;

function dayNumber(date: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new Error(`not a calendar date: "${date}"`);
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / DAY_MS;
}

export function xirr(flows: readonly DatedFlow[]): number | null {
  const points = flows
    .filter((f) => f.amount !== 0)
    .map((f) => ({ day: dayNumber(f.date), amount: f.amount }));
  if (points.length < 2) return null;
  const hasIn = points.some((p) => p.amount < 0);
  const hasOut = points.some((p) => p.amount > 0);
  if (!hasIn || !hasOut) return null;

  const first = Math.min(...points.map((p) => p.day));
  const years = points.map((p) => (p.day - first) / 365);

  const npv = (rate: number): number => {
    let sum = 0;
    for (let i = 0; i < points.length; i++) {
      sum += points[i].amount / Math.pow(1 + rate, years[i]);
    }
    return sum;
  };
  const dnpv = (rate: number): number => {
    let sum = 0;
    for (let i = 0; i < points.length; i++) {
      if (years[i] === 0) continue;
      sum -= (years[i] * points[i].amount) / Math.pow(1 + rate, years[i] + 1);
    }
    return sum;
  };

  let rate = 0.1;
  for (let i = 0; i < MAX_NEWTON; i++) {
    const value = npv(rate);
    const slope = dnpv(rate);
    if (!Number.isFinite(value) || !Number.isFinite(slope) || slope === 0) break;
    const next = rate - value / slope;
    if (!Number.isFinite(next) || next <= MIN_RATE || next > MAX_RATE) break;
    if (Math.abs(next - rate) < TOLERANCE) {
      return Math.abs(npv(next)) < 1e-6 * scale(points) ? next : bisect(npv, points);
    }
    rate = next;
  }
  return bisect(npv, points);
}

function scale(points: { amount: number }[]): number {
  return Math.max(1, ...points.map((p) => Math.abs(p.amount)));
}

function bisect(npv: (r: number) => number, points: { amount: number }[]): number | null {
  let lo = MIN_RATE;
  let hi = 1;
  let fLo = npv(lo);
  let fHi = npv(hi);
  while (Number.isFinite(fHi) && Math.sign(fLo) === Math.sign(fHi) && hi < MAX_RATE) {
    hi *= 2;
    fHi = npv(hi);
  }
  if (!Number.isFinite(fLo) || !Number.isFinite(fHi) || Math.sign(fLo) === Math.sign(fHi)) {
    return null;
  }
  for (let i = 0; i < MAX_BISECT; i++) {
    const mid = (lo + hi) / 2;
    const fMid = npv(mid);
    if (Math.abs(fMid) < 1e-9 * scale(points) || hi - lo < TOLERANCE) return mid;
    if (Math.sign(fMid) === Math.sign(fLo)) {
      lo = mid;
      fLo = fMid;
    } else {
      hi = mid;
    }
  }
  return (lo + hi) / 2;
}
