/**
 * Investment Buddy holdings: the /investments page and its JSON API.
 *
 * Reads and writes only the local finance folder (holdings file); it never
 * touches the market database.
 */

import { Router, type Request, type Response } from 'express';
import { join } from 'node:path';
import {
  confirmHolding,
  formatMoney,
  loadHoldings,
  minorToDecimal,
  parseMoney,
  saveHoldings,
  summarizeHoldings,
  type HoldingSummary,
  type Minor,
} from '@stock-buddy/finance';

export interface InvestmentsOptions {
  /** The finance folder holding holdings.json. */
  dataDir: string;
  /** Directory of the static page files. */
  publicDir: string;
  /** Today's date in Asia/Dhaka, YYYY-MM-DD; injectable for tests. */
  today?: () => string;
}

/** Calendar date in Asia/Dhaka. */
export function dhakaToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Dhaka',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function money(minor: Minor | null): { minor: Minor | null; decimal: string | null; display: string | null } {
  if (minor === null) return { minor: null, decimal: null, display: null };
  return { minor, decimal: minorToDecimal(minor), display: formatMoney(minor) };
}

function round(value: number | null, places: number): number | null {
  if (value === null) return null;
  const f = 10 ** places;
  return Math.round(value * f) / f;
}

function present(s: HoldingSummary) {
  return {
    id: s.id,
    name: s.name,
    manager: s.manager,
    kind: s.kind,
    status: s.status,
    invested: money(s.investedMinor),
    value: money(s.valueMinor),
    cash: money(s.cashMinor),
    valueSource: s.valueSource,
    valueAsOf: s.valueAsOf,
    gain: money(s.gainMinor),
    gainPct: round(s.gainPct, 2),
    xirrPct: round(s.xirrPct, 2),
    units: s.units,
    price: money(s.priceMinor),
    exitLoad: s.exitLoad,
    exitLoadFreeFrom: s.exitLoadFreeFrom,
    indicative: s.indicative
      ? { units: s.indicative.units, price: money(s.indicative.priceMinor), note: s.indicative.note }
      : null,
    cashFlows: s.cashFlows.map((f) => ({
      date: f.date,
      kind: f.kind,
      reinvested: f.reinvested ?? false,
      amount: money(f.amountMinor),
    })),
  };
}

export function investmentsPayload(dataDir: string) {
  const { holdings, totals } = summarizeHoldings(loadHoldings(dataDir));
  return {
    holdings: holdings.map(present),
    totals: {
      invested: money(totals.investedMinor),
      value: money(totals.valueMinor),
      gain: money(totals.gainMinor),
      gainPct: round(totals.gainPct, 2),
      xirrPct: round(totals.xirrPct, 2),
      unconfirmedCount: totals.unconfirmedCount,
    },
  };
}

function badRequest(res: Response, message: string): void {
  res.status(400).json({ error: message });
}

export function createInvestmentsRouter(options: InvestmentsOptions): Router {
  const router = Router();
  const today = options.today ?? (() => dhakaToday());

  router.get('/investments', (_req: Request, res: Response) => {
    res.sendFile(join(options.publicDir, 'investments.html'));
  });

  router.get('/api/investments', (_req: Request, res: Response) => {
    res.json(investmentsPayload(options.dataDir));
  });

  router.post('/api/investments/:id/confirm', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { units?: unknown; price?: unknown; asOf?: unknown };
    const units = typeof body.units === 'string' ? Number(body.units.replace(/,/g, '')) : Number(body.units);
    if (!Number.isFinite(units) || units <= 0) return badRequest(res, 'units must be a positive number');
    let priceMinor: Minor;
    try {
      priceMinor = parseMoney(String(body.price ?? ''));
    } catch {
      return badRequest(res, 'price must be an amount in BDT, for example 12.50');
    }
    if (priceMinor <= 0) return badRequest(res, 'price must be more than zero');
    const asOf = body.asOf === undefined || body.asOf === '' ? today() : String(body.asOf);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return badRequest(res, 'asOf must be YYYY-MM-DD');

    const holdings = loadHoldings(options.dataDir);
    const index = holdings.findIndex((h) => h.id === req.params.id);
    if (index === -1) {
      res.status(404).json({ error: `no holding with id ${req.params.id}` });
      return;
    }
    holdings[index] = confirmHolding(holdings[index], { units, priceMinor, asOf });
    saveHoldings(options.dataDir, holdings);
    res.json(investmentsPayload(options.dataDir));
  });

  return router;
}
