/**
 * Holdings, fully editable from the page: add a holding, edit its fields,
 * record a deposit, payout or valuation, edit or remove one of its cash
 * flows, and delete it. Each change is one `put` of the whole holding (or a
 * `delete`), so the usual undo, history and restore apply. XIRR and gain stay
 * derived on read.
 *
 * Cash flows carry no ids of their own; one is addressed by a key built from
 * its date, kind, amount and how many identical flows come before it, so a
 * key always names the same flow until that flow changes.
 */

import { minorToDecimal, unitsTimesPrice, sumMinor } from '../money.js';
import type { CashFlow, CashFlowKind, Holding, HoldingKind, Position } from '../holdings.js';
import { LedgerInputError, amountInput, isCalendarDate, newId } from '../ledger/model.js';
import type { EventPayload } from '../store/events.js';
import type { FinanceStoreApi } from '../store/store.js';
import { holdingsOf } from '../store/holdings-store.js';

export const HOLDING_KINDS: readonly HoldingKind[] = ['sip', 'lump-sum', 'share', 'deposit'];
export const CASH_FLOW_KINDS: readonly CashFlowKind[] = ['deposit', 'dividend', 'withdrawal'];

export interface HoldingInput {
  name?: unknown;
  manager?: unknown;
  kind?: unknown;
  exitLoadPct?: unknown;
  exitLoadMonths?: unknown;
}

export interface FlowInput {
  date?: unknown;
  kind?: unknown;
  amount?: unknown;
  reinvested?: unknown;
}

export interface ValuationInput {
  asOf?: unknown;
  units?: unknown;
  price?: unknown;
  value?: unknown;
  cash?: unknown;
  source?: unknown;
}

function text(value: unknown, label: string, max: number, required = false): string {
  if (value === undefined || value === null) {
    if (required) throw new LedgerInputError(`${label} is required`);
    return '';
  }
  if (typeof value !== 'string') throw new LedgerInputError(`${label} must be text`);
  const t = value.trim().replace(/\s+/g, ' ');
  if (required && !t) throw new LedgerInputError(`${label} is required`);
  if (t.length > max) throw new LedgerInputError(`${label} is longer than ${max} characters`);
  return t;
}

function positiveNumber(value: unknown, label: string): number {
  const n = typeof value === 'string' ? Number(value.replace(/,/g, '').trim()) : Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new LedgerInputError(`${label} must be a positive number`);
  return n;
}

function blank(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

/** The holding's fields from a form; cash flows, position and status are kept from `base`. */
export function buildHolding(input: HoldingInput, base?: Holding): Holding {
  const kind = input.kind ?? base?.kind;
  if (typeof kind !== 'string' || !(HOLDING_KINDS as readonly string[]).includes(kind)) {
    throw new LedgerInputError(`kind must be one of ${HOLDING_KINDS.join(', ')}`);
  }
  let exitLoad = base?.exitLoad ?? null;
  if (input.exitLoadPct !== undefined || input.exitLoadMonths !== undefined) {
    if (blank(input.exitLoadPct) && blank(input.exitLoadMonths)) exitLoad = null;
    else {
      const ratePct = positiveNumber(input.exitLoadPct, 'exit load percentage');
      const months = positiveNumber(input.exitLoadMonths, 'exit load window in months');
      if (!Number.isInteger(months) || months > 120) throw new LedgerInputError('exit load window must be a whole number of months');
      exitLoad = { ratePct, windowMonths: months, note: `${ratePct}% within ${months} month${months === 1 ? '' : 's'} of purchase` };
    }
  }
  return {
    id: base?.id ?? newId('hold'),
    name: text(input.name ?? base?.name, 'name', 120, true),
    manager: text(input.manager ?? base?.manager ?? '', 'manager', 120),
    kind: kind as HoldingKind,
    status: base?.status ?? 'unconfirmed',
    cashFlows: base?.cashFlows ?? [],
    position: base?.position ?? null,
    exitLoad,
    indicative: base?.indicative ?? null,
  };
}

export function buildFlow(input: FlowInput): CashFlow {
  if (!isCalendarDate(input.date)) throw new LedgerInputError('date must be a date, YYYY-MM-DD');
  if (typeof input.kind !== 'string' || !(CASH_FLOW_KINDS as readonly string[]).includes(input.kind)) {
    throw new LedgerInputError(`kind must be one of ${CASH_FLOW_KINDS.join(', ')}`);
  }
  const flow: CashFlow = { date: input.date, amountMinor: amountInput(input.amount, 'amount'), kind: input.kind as CashFlowKind };
  if (flow.kind === 'dividend') flow.reinvested = input.reinvested === true || input.reinvested === 'true' || input.reinvested === 'on';
  return flow;
}

/** Keys for a holding's cash flows, in their stored order. */
export function flowKeys(flows: readonly CashFlow[]): string[] {
  const seen = new Map<string, number>();
  return flows.map((f) => {
    const base = `${f.date}|${f.kind}|${f.amountMinor}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return `${base}|${n}`;
  });
}

/** A position held "at cost" follows the money put in. */
function refreshCost(h: Holding): Holding {
  if (!h.position || h.position.source !== 'cost') return h;
  const invested = sumMinor(h.cashFlows.filter((f) => f.kind === 'deposit').map((f) => f.amountMinor));
  const lastDate = h.cashFlows.map((f) => f.date).sort().pop() ?? h.position.asOf;
  return { ...h, position: { ...h.position, valueMinor: invested, asOf: lastDate } };
}

export function buildValuation(input: ValuationInput, base: Holding, today: string): Position {
  const asOf = blank(input.asOf) ? today : input.asOf;
  if (!isCalendarDate(asOf)) throw new LedgerInputError('as-of date must be a date, YYYY-MM-DD');
  const units = blank(input.units) ? null : positiveNumber(input.units, 'units');
  const priceMinor = blank(input.price) ? null : amountInput(input.price, 'price per unit');
  let valueMinor: number;
  if (units !== null && priceMinor !== null) valueMinor = unitsTimesPrice(units, priceMinor);
  else if (!blank(input.value)) valueMinor = amountInput(input.value, 'value', { signed: true });
  else throw new LedgerInputError('enter units and price, or the value');
  if (valueMinor < 0) throw new LedgerInputError('value cannot be negative');
  const cashMinor = blank(input.cash) ? (base.position?.cashMinor ?? 0) : amountInput(input.cash, 'cash in the holding', { signed: true });
  const source = input.source === 'statement' ? 'statement' : 'manual';
  return { asOf, units, priceMinor, valueMinor, cashMinor, source };
}

async function load(store: FinanceStoreApi, id: string): Promise<Holding> {
  const holding = holdingsOf(await store.readAll()).find((h) => h.id === id);
  if (!holding) throw new LedgerInputError(`no holding with id ${id}`, 404);
  return holding;
}

async function save(store: FinanceStoreApi, h: Holding): Promise<Holding> {
  await store.append([{ entity: 'holding', op: 'put', payload: h as unknown as EventPayload }]);
  return h;
}

export async function addHolding(store: FinanceStoreApi, input: HoldingInput & { firstDeposit?: FlowInput | null }): Promise<Holding> {
  let h = buildHolding(input);
  if (input.firstDeposit && !blank(input.firstDeposit.amount)) {
    h = { ...h, cashFlows: [buildFlow({ ...input.firstDeposit, kind: 'deposit' })] };
  }
  return save(store, h);
}

export async function updateHolding(store: FinanceStoreApi, id: string, input: HoldingInput): Promise<Holding> {
  return save(store, buildHolding(input, await load(store, id)));
}

export async function deleteHolding(store: FinanceStoreApi, id: string): Promise<void> {
  await load(store, id);
  await store.append([{ entity: 'holding', op: 'delete', payload: { id } }]);
}

export async function addFlow(store: FinanceStoreApi, id: string, input: FlowInput): Promise<Holding> {
  const h = await load(store, id);
  return save(store, refreshCost({ ...h, cashFlows: [...h.cashFlows, buildFlow(input)] }));
}

function flowIndex(h: Holding, key: unknown): number {
  const i = typeof key === 'string' ? flowKeys(h.cashFlows).indexOf(key) : -1;
  if (i < 0) throw new LedgerInputError('that cash flow changed or is gone; reload and try again', 409);
  return i;
}

export async function updateFlow(store: FinanceStoreApi, id: string, key: string, input: FlowInput): Promise<Holding> {
  const h = await load(store, id);
  const i = flowIndex(h, key);
  const old = h.cashFlows[i];
  const flow = buildFlow({ date: old.date, kind: old.kind, amount: minorToDecimal(old.amountMinor), reinvested: old.reinvested, ...input });
  const cashFlows = h.cashFlows.map((f, j) => (j === i ? flow : f));
  return save(store, refreshCost({ ...h, cashFlows }));
}

export async function deleteFlow(store: FinanceStoreApi, id: string, key: string): Promise<Holding> {
  const h = await load(store, id);
  const i = flowIndex(h, key);
  return save(store, refreshCost({ ...h, cashFlows: h.cashFlows.filter((_, j) => j !== i) }));
}

/** Records what the holding is worth on a date; the holding becomes confirmed. */
export async function recordValuation(store: FinanceStoreApi, id: string, input: ValuationInput, today: string): Promise<Holding> {
  const h = await load(store, id);
  return save(store, { ...h, status: 'confirmed', position: buildValuation(input, h, today) });
}
