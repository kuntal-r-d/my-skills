/**
 * Calendar periods for the ledger views: day, week, month and year.
 *
 * Dates are Asia/Dhaka calendar dates (YYYY-MM-DD) and are handled as plain
 * calendar arithmetic, never as instants. A week starts on Saturday by
 * default (the Bangladesh working week); `weekStartsOn` (0 Sunday to
 * 6 Saturday) changes it.
 */

import { addDays, addMonths } from '../holdings.js';
import { isCalendarDate } from './model.js';

export const PERIOD_KINDS = ['day', 'week', 'month', 'year'] as const;
export type PeriodKind = (typeof PERIOD_KINDS)[number];

export const SATURDAY = 6;

export interface Period {
  kind: PeriodKind;
  /** First day, inclusive. */
  start: string;
  /** Last day, inclusive. */
  end: string;
}

export function isPeriodKind(value: unknown): value is PeriodKind {
  return typeof value === 'string' && (PERIOD_KINDS as readonly string[]).includes(value);
}

export function isWeekStart(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 6;
}

/** 0 Sunday to 6 Saturday. */
export function dayOfWeek(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

function check(date: string): void {
  if (!isCalendarDate(date)) throw new Error(`not a calendar date: "${date}"`);
}

/** The period of the given kind that contains `date`. */
export function periodOf(kind: PeriodKind, date: string, weekStartsOn: number = SATURDAY): Period {
  check(date);
  if (!isWeekStart(weekStartsOn)) throw new Error('weekStartsOn must be 0 (Sunday) to 6 (Saturday)');
  switch (kind) {
    case 'day':
      return { kind, start: date, end: date };
    case 'week': {
      const back = (dayOfWeek(date) - weekStartsOn + 7) % 7;
      const start = addDays(date, -back);
      return { kind, start, end: addDays(start, 6) };
    }
    case 'month': {
      const start = `${date.slice(0, 7)}-01`;
      return { kind, start, end: addDays(addMonths(start, 1), -1) };
    }
    case 'year':
      return { kind, start: `${date.slice(0, 4)}-01-01`, end: `${date.slice(0, 4)}-12-31` };
  }
}

/** The period `steps` periods away (negative is earlier). */
export function shiftPeriod(period: Period, steps: number, weekStartsOn: number = SATURDAY): Period {
  switch (period.kind) {
    case 'day':
      return periodOf('day', addDays(period.start, steps), weekStartsOn);
    case 'week':
      return periodOf('week', addDays(period.start, 7 * steps), weekStartsOn);
    case 'month':
      return periodOf('month', addMonths(period.start, steps), weekStartsOn);
    case 'year':
      return periodOf('year', addMonths(period.start, 12 * steps), weekStartsOn);
  }
}

export function inPeriod(date: string, period: { start: string; end: string }): boolean {
  return date >= period.start && date <= period.end;
}

/** Every date from start to end, inclusive. */
export function datesOf(period: { start: string; end: string }): string[] {
  const out: string[] = [];
  for (let d = period.start; d <= period.end; d = addDays(d, 1)) out.push(d);
  return out;
}
