/**
 * The ledger: accounts, categories and transactions.
 *
 * Every amount is an integer number of minor units (poisha). A transaction's
 * amount is always positive; `direction` says which way the money moved.
 * Transfers between Kuntal's own accounts (two legs sharing a `transferId`,
 * or one leg when the other account is not tracked, or any transaction in a
 * category of kind `transfer`) are neither income nor expense.
 */

import { randomBytes } from 'node:crypto';
import { MoneyError, parseMoney, type Minor } from '../money.js';

export const ACCOUNT_KINDS = ['bank', 'card', 'wallet', 'cash', 'investment'] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

export const CATEGORY_KINDS = ['income', 'expense', 'transfer'] as const;
export type CategoryKind = (typeof CATEGORY_KINDS)[number];

export const DIRECTIONS = ['in', 'out'] as const;
export type Direction = (typeof DIRECTIONS)[number];

export const CHANNELS = ['card', 'BEFTN', 'NPSB', 'wallet', 'cash', 'other'] as const;
export type Channel = (typeof CHANNELS)[number];

export const SOURCES = ['manual', 'alert', 'statement'] as const;
export type TransactionSource = (typeof SOURCES)[number];

export interface Account {
  id: string;
  name: string;
  institution: string;
  kind: AccountKind;
  /** Last four digits of the account or card number, never more. */
  last4: string | null;
  /** Balance at the start of `openingDate`, signed (a card owed is negative). */
  openingBalanceMinor: Minor;
  openingDate: string;
  currency: 'BDT';
  /** Hidden from pickers but kept in balances and reports; set when an account with history is retired. */
  archived?: boolean;
}

export interface Category {
  id: string;
  name: string;
  kind: CategoryKind;
  parentId: string | null;
}

export interface Transaction {
  id: string;
  /** Calendar date in Asia/Dhaka. */
  date: string;
  /** HH:MM in Asia/Dhaka when known. */
  time: string | null;
  accountId: string;
  /** Always positive. */
  amountMinor: Minor;
  direction: Direction;
  categoryId: string | null;
  payee: string;
  note: string;
  channel: Channel | null;
  /** Shared by the two legs of a transfer between own accounts. */
  transferId: string | null;
  source: TransactionSource;
  /** Where an imported row came from (a Gmail message id, a statement line). */
  sourceRef: string | null;
  tags: string[];
}

/** A request the ledger refuses; the dashboard answers it with HTTP 400 (or `status`). */
export class LedgerInputError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'LedgerInputError';
  }
}

export const TRANSFER_CATEGORY_ID = 'cat-transfer';

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

const DEFAULT_INCOME = ['Salary', 'Bonus', 'Dividends', 'Interest', 'Refunds', 'Other income'];
const DEFAULT_EXPENSE = [
  'Housing',
  'Food and groceries',
  'Eating out',
  'Transport',
  'Utilities',
  'Mobile and internet',
  'Health',
  'Education',
  'Family',
  'Shopping',
  'Travel',
  'Subscriptions',
  'Fees and charges',
  'Tax',
  'Other expense',
];

/**
 * The default categories. Their ids are fixed, so two devices that both write
 * them converge on the same entities.
 */
export const DEFAULT_CATEGORIES: readonly Category[] = Object.freeze([
  ...DEFAULT_INCOME.map((name) => ({ id: `cat-income-${slug(name)}`, name, kind: 'income' as const, parentId: null })),
  ...DEFAULT_EXPENSE.map((name) => ({ id: `cat-expense-${slug(name)}`, name, kind: 'expense' as const, parentId: null })),
  { id: TRANSFER_CATEGORY_ID, name: 'Transfer between own accounts', kind: 'transfer' as const, parentId: null },
]);

export function newId(prefix: string): string {
  return `${prefix}-${randomBytes(8).toString('hex')}`;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function text(value: unknown, label: string, { required = false, max = 200 } = {}): string {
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

function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T;
  throw new LedgerInputError(`${label} must be one of ${allowed.join(', ')}`);
}

function date(value: unknown, label: string): string {
  if (!isCalendarDate(value)) throw new LedgerInputError(`${label} must be a date, YYYY-MM-DD`);
  return value;
}

/** An amount typed by a person ("1,250.50", 1250.5) or given in minor units. */
export function amountInput(value: unknown, label: string, { signed = false } = {}): Minor {
  let minor: Minor;
  try {
    if (typeof value === 'number' || typeof value === 'string') minor = parseMoney(String(value));
    else throw new MoneyError('missing');
  } catch {
    throw new LedgerInputError(`${label} must be an amount in BDT, for example 1,250.50`);
  }
  if (!signed && minor <= 0) throw new LedgerInputError(`${label} must be more than zero`);
  return minor;
}

export interface AccountInput {
  name?: unknown;
  institution?: unknown;
  kind?: unknown;
  last4?: unknown;
  openingBalance?: unknown;
  openingDate?: unknown;
}

export function buildAccount(input: AccountInput, id: string = newId('acc')): Account {
  const last4Raw = input.last4 === undefined || input.last4 === null ? '' : String(input.last4).trim();
  if (last4Raw && !/^\d{4}$/.test(last4Raw)) throw new LedgerInputError('last4 must be exactly the last four digits');
  return {
    id,
    name: text(input.name, 'name', { required: true, max: 80 }),
    institution: text(input.institution, 'institution', { max: 80 }),
    kind: oneOf(input.kind, ACCOUNT_KINDS, 'kind'),
    last4: last4Raw || null,
    openingBalanceMinor:
      input.openingBalance === undefined || input.openingBalance === '' ? 0 : amountInput(input.openingBalance, 'opening balance', { signed: true }),
    openingDate: date(input.openingDate, 'opening date'),
    currency: 'BDT',
  };
}

export interface CategoryInput {
  name?: unknown;
  kind?: unknown;
  parentId?: unknown;
}

export function buildCategory(input: CategoryInput, categories: readonly Category[], id: string = newId('cat')): Category {
  const name = text(input.name, 'name', { required: true, max: 60 });
  const kind = oneOf(input.kind, CATEGORY_KINDS, 'kind');
  let parentId: string | null = null;
  if (input.parentId !== undefined && input.parentId !== null && input.parentId !== '') {
    if (typeof input.parentId !== 'string') throw new LedgerInputError('parent must be a category id');
    const byId = new Map(categories.map((c) => [c.id, c]));
    const parent = byId.get(input.parentId);
    if (!parent) throw new LedgerInputError('parent category does not exist');
    if (parent.kind !== kind) throw new LedgerInputError('a parent category must be of the same kind');
    // Refuse a cycle: walking up from the parent must never reach this category.
    let cursor: Category | undefined = parent;
    for (let depth = 0; cursor; depth++) {
      if (cursor.id === id || depth > categories.length) throw new LedgerInputError('a category cannot be its own parent');
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
    parentId = parent.id;
  }
  const clash = categories.find((c) => c.id !== id && c.kind === kind && c.parentId === parentId && c.name.toLowerCase() === name.toLowerCase());
  if (clash) throw new LedgerInputError(`there is already a ${kind} category named ${clash.name}`);
  return { id, name, kind, parentId };
}

export interface TransactionInput {
  date?: unknown;
  time?: unknown;
  accountId?: unknown;
  amount?: unknown;
  direction?: unknown;
  categoryId?: unknown;
  payee?: unknown;
  note?: unknown;
  channel?: unknown;
  tags?: unknown;
}

export interface LedgerRefs {
  accounts: readonly Account[];
  categories: readonly Category[];
}

function tags(value: unknown): string[] {
  if (value === undefined || value === null || value === '') return [];
  const list = Array.isArray(value) ? value : String(value).split(',');
  const out: string[] = [];
  for (const raw of list) {
    if (typeof raw !== 'string') throw new LedgerInputError('tags must be text');
    const t = raw.trim().toLowerCase().replace(/\s+/g, '-');
    if (t && !out.includes(t)) out.push(t);
  }
  if (out.length > 20) throw new LedgerInputError('at most 20 tags');
  return out;
}

/** Refuses a category whose kind does not fit the direction. */
export function checkCategoryFits(category: Category | undefined, direction: Direction, transfer: boolean): void {
  if (!category) return;
  if (transfer && category.kind !== 'transfer') throw new LedgerInputError('a transfer between own accounts takes a transfer category');
  if (category.kind === 'income' && direction !== 'in') throw new LedgerInputError(`${category.name} is an income category; it fits money in only`);
  if (category.kind === 'expense' && direction !== 'out') throw new LedgerInputError(`${category.name} is an expense category; it fits money out only`);
}

/**
 * Builds a manual income or expense transaction from a form. `base` is the
 * transaction being edited; fields it carries that a form does not set
 * (source, sourceRef, transferId) are kept.
 */
export function buildTransaction(input: TransactionInput, refs: LedgerRefs, base?: Transaction): Transaction {
  const accountId = text(input.accountId, 'account', { required: true });
  if (!refs.accounts.some((a) => a.id === accountId)) throw new LedgerInputError('account does not exist');
  const direction = base?.transferId ? base.direction : oneOf(input.direction, DIRECTIONS, 'direction');
  let categoryId: string | null = null;
  if (input.categoryId !== undefined && input.categoryId !== null && input.categoryId !== '') {
    if (typeof input.categoryId !== 'string') throw new LedgerInputError('category must be a category id');
    categoryId = input.categoryId;
  }
  const category = categoryId ? refs.categories.find((c) => c.id === categoryId) : undefined;
  if (categoryId && !category) throw new LedgerInputError('category does not exist');
  checkCategoryFits(category, direction, Boolean(base?.transferId));
  const timeRaw = input.time === undefined || input.time === null ? '' : String(input.time).trim();
  if (timeRaw && !TIME.test(timeRaw)) throw new LedgerInputError('time must be HH:MM');
  const channel = input.channel === undefined || input.channel === null || input.channel === '' ? null : oneOf(input.channel, CHANNELS, 'channel');
  return {
    id: base?.id ?? newId('tx'),
    date: date(input.date, 'date'),
    time: timeRaw || null,
    accountId,
    amountMinor: amountInput(input.amount, 'amount'),
    direction,
    categoryId,
    payee: text(input.payee, 'payee', { max: 120 }),
    note: text(input.note, 'note', { max: 500 }),
    channel,
    transferId: base?.transferId ?? null,
    source: base?.source ?? 'manual',
    sourceRef: base?.sourceRef ?? null,
    tags: tags(input.tags),
  };
}

export interface TransferInput {
  date?: unknown;
  time?: unknown;
  fromAccountId?: unknown;
  /** Empty when the receiving account is not tracked. */
  toAccountId?: unknown;
  amount?: unknown;
  categoryId?: unknown;
  payee?: unknown;
  note?: unknown;
  channel?: unknown;
  tags?: unknown;
}

/** The legs of a transfer: out of one own account and, when tracked, into another. */
export function buildTransfer(input: TransferInput, refs: LedgerRefs, transferId: string = newId('trf')): Transaction[] {
  const from = text(input.fromAccountId, 'from account', { required: true });
  const to = text(input.toAccountId, 'to account');
  if (to && to === from) throw new LedgerInputError('a transfer needs two different accounts');
  if (to && !refs.accounts.some((a) => a.id === to)) throw new LedgerInputError('to account does not exist');
  const categoryId = input.categoryId === undefined || input.categoryId === '' || input.categoryId === null ? TRANSFER_CATEGORY_ID : input.categoryId;
  const shared = {
    date: input.date,
    time: input.time,
    amount: input.amount,
    categoryId: refs.categories.some((c) => c.id === categoryId) ? categoryId : null,
    payee: input.payee,
    note: input.note,
    channel: input.channel,
    tags: input.tags,
  };
  const template: Transaction = {
    id: '',
    date: '',
    time: null,
    accountId: '',
    amountMinor: 1,
    direction: 'out',
    categoryId: null,
    payee: '',
    note: '',
    channel: null,
    transferId,
    source: 'manual',
    sourceRef: null,
    tags: [],
  };
  const out = buildTransaction({ ...shared, accountId: from }, refs, { ...template, id: newId('tx'), direction: 'out' });
  if (!to) return [out];
  const inLeg = buildTransaction({ ...shared, accountId: to }, refs, { ...template, id: newId('tx'), direction: 'in' });
  return [out, inLeg];
}

/** Neither income nor expense: a leg of an own-account transfer, or a transfer category. */
export function isTransfer(tx: Transaction, categoriesById: ReadonlyMap<string, Category>): boolean {
  if (tx.transferId) return true;
  const c = tx.categoryId ? categoriesById.get(tx.categoryId) : undefined;
  return c?.kind === 'transfer';
}

/** The signed effect on its account's balance. */
export function signedAmount(tx: Transaction): Minor {
  return tx.direction === 'in' ? tx.amountMinor : -tx.amountMinor;
}
