/**
 * The review queue: every row an alert gives waits here as a `reviewItem`
 * until Kuntal accepts or skips it. Nothing reaches the ledger until it is
 * accepted, and accepting writes exactly one transaction (two legs only when
 * he names the receiving own account of a transfer).
 *
 * An item keeps only the parsed fields and the Gmail message id; never the
 * email body.
 */

import { createHash } from 'node:crypto';
import { formatMoney, type Minor } from '../money.js';
import {
  LedgerInputError,
  TRANSFER_CATEGORY_ID,
  amountInput,
  buildAccount,
  checkCategoryFits,
  isCalendarDate,
  newId,
  type Account,
  type Category,
  type Direction,
  type Transaction,
} from '../ledger/model.js';
import { ledgerOf, type LedgerView } from '../ledger/ledger-store.js';
import { entitiesOf, type EventPayload, type NewEvent } from '../store/events.js';
import type { FinanceStoreApi, ReadResult } from '../store/store.js';
import { DEFAULT_CATEGORIES } from '../ledger/model.js';
import type { AlertKind, AlertRow, Institution } from './types.js';

export type ReviewStatus = 'pending' | 'accepted' | 'skipped' | 'warning';

export interface ReviewItem {
  id: string;
  /** The row's sourceRef: the Gmail message id, with a suffix for a second row. */
  sourceRef: string;
  messageId: string;
  senderId: string;
  institution: Institution;
  status: ReviewStatus;
  /** The row as the parser read it; null for a warning. */
  parsed: AlertRow | null;
  warnings: string[];
  /** The fields Kuntal can edit before accepting; they start as parsed. */
  date: string | null;
  time: string | null;
  amountMinor: Minor | null;
  direction: Direction | null;
  kind: AlertKind | null;
  payee: string;
  note: string;
  /** An explicit choice; null means "use the match or the suggestion". */
  accountId: string | null;
  toAccountId: string | null;
  categoryId: string | null;
  queuedAt: string;
  decidedAt: string | null;
  transactionIds: string[];
}

export interface Rule {
  id: string;
  /** Case-insensitive text to look for. */
  contains: string;
  /** `payee`: the payee only; `text`: payee and the alert's description. */
  field: 'payee' | 'text';
  categoryId: string;
}

export function reviewItemId(ref: string): string {
  return `rev-${createHash('sha256').update(ref).digest('hex').slice(0, 24)}`;
}

export function itemFromRow(row: AlertRow, messageId: string, senderId: string, warnings: string[], queuedAt: string): ReviewItem {
  return {
    id: reviewItemId(row.sourceRef),
    sourceRef: row.sourceRef,
    messageId,
    senderId,
    institution: row.institution,
    status: 'pending',
    parsed: row,
    warnings,
    date: row.date,
    time: row.time,
    amountMinor: row.amountMinor,
    direction: row.direction,
    kind: row.kind,
    payee: row.payee,
    note: row.foreign ? `${row.foreign.currency} ${row.foreign.amount}: enter the BDT amount from the statement` : '',
    accountId: null,
    toAccountId: null,
    categoryId: null,
    queuedAt,
    decidedAt: null,
    transactionIds: [],
  };
}

export function warningItem(messageId: string, senderId: string, institution: Institution, warnings: string[], queuedAt: string): ReviewItem {
  return {
    id: reviewItemId(`${messageId}#warning`),
    sourceRef: messageId,
    messageId,
    senderId,
    institution,
    status: 'warning',
    parsed: null,
    warnings,
    date: null,
    time: null,
    amountMinor: null,
    direction: null,
    kind: null,
    payee: '',
    note: '',
    accountId: null,
    toAccountId: null,
    categoryId: null,
    queuedAt,
    decidedAt: null,
    transactionIds: [],
  };
}

// ---------------------------------------------------------------------------
// Matching an alert to an account
// ---------------------------------------------------------------------------

const INSTITUTION_WORDS: Record<Institution, RegExp> = {
  brac: /\bbrac\b|\bbbl\b/i,
  scb: /standard\s*chartered|\bscb?\b|stanchart/i,
  mtb: /mutual\s*trust|\bmtb\b/i,
  city: /\bcity\b|citytouch/i,
  ebl: /eastern\s*bank|\bebl\b/i,
};

export const INSTITUTION_LABELS: Record<Institution, string> = {
  brac: 'BRAC Bank',
  scb: 'Standard Chartered',
  mtb: 'Mutual Trust Bank',
  city: 'City Bank',
  ebl: 'Eastern Bank',
};

/** Accounts carry `alertKeys` ("<institution>:<tail>") once Kuntal maps an alert to them. */
export type MatchableAccount = Account & { alertKeys?: string[] };

export function alertKey(institution: Institution, tail: string): string {
  return `${institution}:${tail}`;
}

export interface AccountMatch {
  accountId: string | null;
  reason: 'mapped' | 'matched' | 'chosen' | 'none' | 'several' | 'no-number';
}

/** The account an alert row belongs to: by an earlier mapping, else institution plus the visible last digits. */
export function matchAccount(item: Pick<ReviewItem, 'institution' | 'parsed'>, accounts: readonly MatchableAccount[]): AccountMatch {
  const tail = item.parsed?.accountTail ?? null;
  if (!tail) return { accountId: null, reason: 'no-number' };
  const key = alertKey(item.institution, tail);
  const mapped = accounts.filter((a) => a.alertKeys?.includes(key));
  if (mapped.length === 1) return { accountId: mapped[0].id, reason: 'mapped' };
  const type = item.parsed?.accountType ?? null;
  const found = accounts.filter(
    (a) =>
      INSTITUTION_WORDS[item.institution].test(`${a.institution} ${a.name}`) &&
      a.last4 !== null &&
      a.last4.endsWith(tail) &&
      (type === null || (type === 'card') === (a.kind === 'card')),
  );
  if (found.length === 1) return { accountId: found[0].id, reason: 'matched' };
  return { accountId: null, reason: found.length > 1 ? 'several' : 'none' };
}

// ---------------------------------------------------------------------------
// Suggestions
// ---------------------------------------------------------------------------

const FEES_CATEGORY_ID = 'cat-expense-fees-and-charges';
const TRANSFER_WORDS = /\bbkash\b|\bnagad\b|\brocket\b|card (bill )?payment|credit card payment|own account/i;

export interface Suggestion {
  categoryId: string | null;
  because: 'transfer' | 'fee' | 'rule' | 'keyword' | null;
  ruleId: string | null;
}

/** A category suggestion; Kuntal confirms it on the review screen. */
export function suggestCategory(item: ReviewItem, rules: readonly Rule[], categories: readonly Category[]): Suggestion {
  const has = (id: string) => categories.some((c) => c.id === id);
  const direction = item.direction ?? 'out';
  if (item.kind === 'transfer' && has(TRANSFER_CATEGORY_ID)) return { categoryId: TRANSFER_CATEGORY_ID, because: 'transfer', ruleId: null };
  if (item.kind === 'fee' && has(FEES_CATEGORY_ID)) return { categoryId: FEES_CATEGORY_ID, because: 'fee', ruleId: null };
  const payee = item.payee.toLowerCase();
  const text = `${item.payee} ${item.parsed?.description ?? ''} ${item.note}`.toLowerCase();
  for (const rule of [...rules].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const needle = rule.contains.trim().toLowerCase();
    if (!needle) continue;
    if (!(rule.field === 'payee' ? payee : text).includes(needle)) continue;
    const category = categories.find((c) => c.id === rule.categoryId);
    if (!category) continue;
    try {
      checkCategoryFits(category, direction, false);
    } catch {
      if (category.kind !== 'transfer') continue;
    }
    return { categoryId: category.id, because: 'rule', ruleId: rule.id };
  }
  if (TRANSFER_WORDS.test(text) && has(TRANSFER_CATEGORY_ID)) return { categoryId: TRANSFER_CATEGORY_ID, because: 'keyword', ruleId: null };
  return { categoryId: null, because: null, ruleId: null };
}

// ---------------------------------------------------------------------------
// Duplicates
// ---------------------------------------------------------------------------

/** A manual transaction with the same account, date, amount and payee (either payee may be blank). */
export function likelyDuplicate(item: ReviewItem, accountId: string | null, transactions: readonly Transaction[]): Transaction | null {
  if (!accountId || item.amountMinor === null || !item.date) return null;
  const payee = item.payee.trim().toLowerCase();
  return (
    transactions.find(
      (t) =>
        t.source === 'manual' &&
        t.accountId === accountId &&
        t.date === item.date &&
        t.amountMinor === item.amountMinor &&
        t.direction === item.direction &&
        (!payee || !t.payee.trim() || t.payee.trim().toLowerCase() === payee),
    ) ?? null
  );
}

// ---------------------------------------------------------------------------
// The queue as the review screen sees it
// ---------------------------------------------------------------------------

export interface QueueRow {
  item: ReviewItem;
  match: AccountMatch;
  /** The account the row will be booked to: Kuntal's choice, else the match. */
  accountId: string | null;
  suggestion: Suggestion;
  /** Kuntal's choice, else the suggestion. */
  categoryId: string | null;
  duplicateOf: Transaction | null;
}

export interface AlertQueue {
  view: LedgerView;
  rows: QueueRow[];
  warnings: ReviewItem[];
  rules: Rule[];
  counts: { pending: number; warnings: number; accepted: number; skipped: number };
}

export function queueOf(read: ReadResult): AlertQueue {
  const view = ledgerOf(read);
  const items = entitiesOf<ReviewItem>(read.state, 'reviewItem');
  const rules = entitiesOf<Rule>(read.state, 'rule');
  const accounts = view.ledger.accounts as MatchableAccount[];
  const rows = items
    .filter((i) => i.status === 'pending')
    .map((item) => {
      const match = item.accountId ? { accountId: item.accountId, reason: 'chosen' as const } : matchAccount(item, accounts);
      const accountId = item.accountId ?? match.accountId;
      const suggestion = suggestCategory(item, rules, view.ledger.categories);
      return {
        item,
        match,
        accountId,
        suggestion,
        categoryId: item.categoryId ?? suggestion.categoryId,
        duplicateOf: likelyDuplicate(item, accountId, view.ledger.transactions),
      };
    })
    .sort((a, b) => ((a.item.date ?? '') < (b.item.date ?? '') ? 1 : (a.item.date ?? '') > (b.item.date ?? '') ? -1 : a.item.id < b.item.id ? -1 : 1));
  return {
    view,
    rows,
    warnings: items.filter((i) => i.status === 'warning').sort((a, b) => (a.queuedAt < b.queuedAt ? 1 : -1)),
    rules,
    counts: {
      pending: rows.length,
      warnings: items.filter((i) => i.status === 'warning').length,
      accepted: items.filter((i) => i.status === 'accepted').length,
      skipped: items.filter((i) => i.status === 'skipped').length,
    },
  };
}

export async function readQueue(store: FinanceStoreApi): Promise<AlertQueue> {
  return queueOf(await store.readAll());
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

function put(entity: NewEvent['entity'], payload: object): NewEvent {
  return { entity, op: 'put', payload: payload as EventPayload };
}

function seedCategories(view: LedgerView): NewEvent[] {
  return view.categoriesSaved ? [] : DEFAULT_CATEGORIES.map((c) => put('category', c));
}

function nowIso(now: () => Date): string {
  return now().toISOString();
}

export interface ItemEdit {
  date?: unknown;
  time?: unknown;
  amount?: unknown;
  direction?: unknown;
  payee?: unknown;
  note?: unknown;
  accountId?: unknown;
  toAccountId?: unknown;
  categoryId?: unknown;
}

function str(value: unknown, label: string, max: number): string {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') throw new LedgerInputError(`${label} must be text`);
  const t = value.trim().replace(/\s+/g, ' ');
  if (t.length > max) throw new LedgerInputError(`${label} is longer than ${max} characters`);
  return t;
}

/** Applies an edit to a pending item; unknown ids and bad values are refused. */
function applyEdit(item: ReviewItem, edit: ItemEdit, view: LedgerView): ReviewItem {
  const next = { ...item };
  if (edit.date !== undefined) {
    if (!isCalendarDate(edit.date)) throw new LedgerInputError('date must be YYYY-MM-DD');
    next.date = edit.date;
  }
  if (edit.time !== undefined) {
    const t = str(edit.time, 'time', 5);
    if (t && !/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) throw new LedgerInputError('time must be HH:MM');
    next.time = t || null;
  }
  if (edit.amount !== undefined && edit.amount !== '') next.amountMinor = amountInput(edit.amount, 'amount');
  if (edit.direction !== undefined) {
    if (edit.direction !== 'in' && edit.direction !== 'out') throw new LedgerInputError('direction must be in or out');
    next.direction = edit.direction;
  }
  if (edit.payee !== undefined) next.payee = str(edit.payee, 'payee', 120);
  if (edit.note !== undefined) next.note = str(edit.note, 'note', 500);
  const accountRef = (value: unknown, label: string): string | null => {
    if (value === null || value === '') return null;
    if (typeof value !== 'string' || !view.ledger.accounts.some((a) => a.id === value)) throw new LedgerInputError(`${label} does not exist`);
    return value;
  };
  if (edit.accountId !== undefined) next.accountId = accountRef(edit.accountId, 'account');
  if (edit.toAccountId !== undefined) next.toAccountId = accountRef(edit.toAccountId, 'to account');
  if (edit.categoryId !== undefined) {
    if (edit.categoryId === null || edit.categoryId === '') next.categoryId = null;
    else if (typeof edit.categoryId !== 'string' || !view.ledger.categories.some((c) => c.id === edit.categoryId)) {
      throw new LedgerInputError('category does not exist');
    } else next.categoryId = edit.categoryId;
  }
  return next;
}

function pendingOrThrow(queue: AlertQueue, id: string): QueueRow {
  const row = queue.rows.find((r) => r.item.id === id);
  if (row) return row;
  throw new LedgerInputError(`no pending review item with id ${id}`, 404);
}

/** Saves edits to pending items without deciding them. */
export async function editItems(store: FinanceStoreApi, edits: Record<string, ItemEdit>): Promise<number> {
  const queue = await readQueue(store);
  const events = Object.entries(edits).map(([id, edit]) => put('reviewItem', applyEdit(pendingOrThrow(queue, id).item, edit, queue.view)));
  if (events.length) await store.append(events);
  return events.length;
}

export interface DecisionResult {
  accepted: number;
  skipped: number;
  transactions: number;
  /** Items already in the ledger under the same sourceRef: marked accepted, nothing written. */
  alreadyBooked: number;
}

/**
 * Accepts items (with any last edits): each becomes one transaction with
 * source "alert" and sourceRef the Gmail message id. All or nothing: one bad
 * item refuses the whole request.
 */
export async function acceptItems(
  store: FinanceStoreApi,
  ids: readonly string[],
  edits: Record<string, ItemEdit> = {},
  now: () => Date = () => new Date(),
): Promise<DecisionResult> {
  if (!ids.length) throw new LedgerInputError('choose at least one row');
  const queue = await readQueue(store);
  const { view } = queue;
  const byRef = new Map(view.ledger.transactions.map((t) => [t.sourceRef, t]));
  const cats = view.ledger.categories;
  const events: NewEvent[] = [];
  const result: DecisionResult = { accepted: 0, skipped: 0, transactions: 0, alreadyBooked: 0 };
  const at = nowIso(now);
  for (const id of new Set(ids)) {
    const row = pendingOrThrow(queue, id);
    const item = applyEdit(row.item, edits[id] ?? {}, view);
    const where = `${item.date ?? 'undated'} ${item.payee || INSTITUTION_LABELS[item.institution]}`;
    const existing = byRef.get(item.sourceRef);
    if (existing) {
      events.push(put('reviewItem', { ...item, status: 'accepted', decidedAt: at, transactionIds: [existing.id] }));
      result.accepted += 1;
      result.alreadyBooked += 1;
      continue;
    }
    const accountId = item.accountId ?? row.match.accountId;
    if (!accountId) throw new LedgerInputError(`${where}: choose or create the account first`);
    if (item.amountMinor === null) throw new LedgerInputError(`${where}: enter the amount in BDT first`);
    if (!item.date || !item.direction) throw new LedgerInputError(`${where}: the row has no date or direction`);
    const categoryId = item.categoryId ?? row.suggestion.categoryId;
    const category = categoryId ? cats.find((c) => c.id === categoryId) : undefined;
    const transfer = category?.kind === 'transfer';
    try {
      checkCategoryFits(category, item.direction, transfer);
    } catch (err) {
      throw new LedgerInputError(`${where}: ${(err as Error).message}`);
    }
    if (item.toAccountId && !transfer) throw new LedgerInputError(`${where}: a receiving account needs a transfer category`);
    if (item.toAccountId && item.toAccountId === accountId) throw new LedgerInputError(`${where}: a transfer needs two different accounts`);
    // Two legs share a transferId; a transfer to an account that is not tracked (a wallet, another bank's card) is one leg with the transfer category.
    const transferId = item.toAccountId ? newId('trf') : null;
    const tx: Transaction = {
      id: newId('tx'),
      date: item.date,
      time: item.time,
      accountId,
      amountMinor: item.amountMinor,
      direction: item.direction,
      categoryId: categoryId ?? null,
      payee: item.payee,
      note: item.note,
      channel: item.parsed?.channel ?? null,
      transferId,
      source: 'alert',
      sourceRef: item.sourceRef,
      tags: [],
    };
    const legs = [tx];
    if (item.toAccountId) {
      legs.push({ ...tx, id: newId('tx'), accountId: item.toAccountId, direction: item.direction === 'out' ? 'in' : 'out', sourceRef: `${item.sourceRef}#to` });
    }
    for (const leg of legs) events.push(put('transaction', leg));
    events.push(put('reviewItem', { ...item, status: 'accepted', decidedAt: at, transactionIds: legs.map((l) => l.id) }));
    result.accepted += 1;
    result.transactions += legs.length;
  }
  await store.append([...(result.transactions ? seedCategories(view) : []), ...events]);
  return result;
}

/** Skips pending items, or dismisses warnings. Writes nothing to the ledger. */
export async function skipItems(store: FinanceStoreApi, ids: readonly string[], now: () => Date = () => new Date()): Promise<DecisionResult> {
  if (!ids.length) throw new LedgerInputError('choose at least one row');
  const read = await store.readAll();
  const items = new Map(entitiesOf<ReviewItem>(read.state, 'reviewItem').map((i) => [i.id, i]));
  const at = nowIso(now);
  const events: NewEvent[] = [];
  for (const id of new Set(ids)) {
    const item = items.get(id);
    if (!item || (item.status !== 'pending' && item.status !== 'warning')) throw new LedgerInputError(`no pending review item with id ${id}`, 404);
    events.push(put('reviewItem', { ...item, status: 'skipped', decidedAt: at }));
  }
  await store.append(events);
  return { accepted: 0, skipped: events.length, transactions: 0, alreadyBooked: 0 };
}

/**
 * Books an alert's account number to an existing account, remembered on the
 * account (`alertKeys`) so later alerts match by themselves, and applied to
 * every pending row with the same institution and number.
 */
export async function mapAccount(store: FinanceStoreApi, itemId: string, accountId: string): Promise<number> {
  const queue = await readQueue(store);
  const row = pendingOrThrow(queue, itemId);
  const account = queue.view.ledger.accounts.find((a) => a.id === accountId) as MatchableAccount | undefined;
  if (!account) throw new LedgerInputError('account does not exist');
  const tail = row.item.parsed?.accountTail;
  const events: NewEvent[] = [];
  if (tail) {
    const key = alertKey(row.item.institution, tail);
    // One number belongs to one account: take it off any other account.
    for (const other of queue.view.ledger.accounts as MatchableAccount[]) {
      if (other.id !== accountId && other.alertKeys?.includes(key)) {
        events.push(put('account', { ...other, alertKeys: other.alertKeys.filter((k) => k !== key) }));
      }
    }
    if (!account.alertKeys?.includes(key)) events.push(put('account', { ...account, alertKeys: [...(account.alertKeys ?? []), key] }));
  }
  const same = queue.rows.filter(
    (r) => r.item.id === itemId || (tail && r.item.institution === row.item.institution && r.item.parsed?.accountTail === tail && !r.item.accountId),
  );
  for (const r of same) events.push(put('reviewItem', { ...r.item, accountId }));
  await store.append(events);
  return same.length;
}

/** Creates an account for an alert's number, mapped to it. */
export async function createAccountForItem(store: FinanceStoreApi, itemId: string, input: Parameters<typeof buildAccount>[0]): Promise<string> {
  const queue = await readQueue(store);
  const row = pendingOrThrow(queue, itemId);
  const tail = row.item.parsed?.accountTail ?? null;
  const account: MatchableAccount = buildAccount({
    institution: INSTITUTION_LABELS[row.item.institution],
    last4: tail && tail.length === 4 ? tail : '',
    ...input,
  });
  if (tail) account.alertKeys = [alertKey(row.item.institution, tail)];
  await store.append([...seedCategories(queue.view), put('account', account)]);
  await mapAccount(store, itemId, account.id);
  return account.id;
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

export function buildRule(input: { contains?: unknown; field?: unknown; categoryId?: unknown }, categories: readonly Category[], id = newId('rule')): Rule {
  const contains = str(input.contains, 'text to look for', 80);
  if (!contains) throw new LedgerInputError('text to look for is required');
  const field = input.field === 'payee' ? 'payee' : input.field === 'text' || input.field === undefined ? 'text' : null;
  if (!field) throw new LedgerInputError('field must be payee or text');
  if (typeof input.categoryId !== 'string' || !categories.some((c) => c.id === input.categoryId)) throw new LedgerInputError('category does not exist');
  return { id, contains, field, categoryId: input.categoryId };
}

export async function addRule(store: FinanceStoreApi, input: { contains?: unknown; field?: unknown; categoryId?: unknown }): Promise<Rule> {
  const read = await store.readAll();
  const view = ledgerOf(read);
  const rule = buildRule(input, view.ledger.categories);
  await store.append([...seedCategories(view), put('rule', rule)]);
  return rule;
}

export async function deleteRule(store: FinanceStoreApi, id: string): Promise<void> {
  const read = await store.readAll();
  if (!read.state.rule.has(id)) throw new LedgerInputError(`no rule with id ${id}`, 404);
  await store.append([{ entity: 'rule', op: 'delete', payload: { id } }]);
}

export async function updateRule(store: FinanceStoreApi, id: string, input: { contains?: unknown; field?: unknown; categoryId?: unknown }): Promise<Rule> {
  const read = await store.readAll();
  if (!read.state.rule.has(id)) throw new LedgerInputError(`no rule with id ${id}`, 404);
  const view = ledgerOf(read);
  const rule = buildRule(input, view.ledger.categories, id);
  await store.append([...seedCategories(view), put('rule', rule)]);
  return rule;
}

// ---------------------------------------------------------------------------
// Review rows both ways
// ---------------------------------------------------------------------------

function itemsOf(read: ReadResult): Map<string, ReviewItem> {
  return new Map(entitiesOf<ReviewItem>(read.state, 'reviewItem').map((i) => [i.id, i]));
}

/** The live transactions an accepted row booked: by id, by transferId, and by its sourceRef. */
function bookedBy(item: ReviewItem, transactions: readonly Transaction[]): Transaction[] {
  const ids = new Set(item.transactionIds);
  const out = transactions.filter(
    (t) => ids.has(t.id) || (t.source === 'alert' && t.sourceRef !== null && (t.sourceRef === item.sourceRef || t.sourceRef.startsWith(`${item.sourceRef}#`))),
  );
  const transfers = new Set(out.map((t) => t.transferId).filter(Boolean));
  for (const t of transactions) if (t.transferId && transfers.has(t.transferId) && !out.includes(t)) out.push(t);
  return out;
}

/**
 * Sends accepted rows back to review: the transactions they booked are
 * deleted (tombstones, so an undo brings them back) and each row waits in
 * the queue again. One append.
 */
export async function sendBackToReview(store: FinanceStoreApi, ids: readonly string[]): Promise<{ rows: number; transactions: number }> {
  if (!Array.isArray(ids) || !ids.length) throw new LedgerInputError('choose at least one row');
  const read = await store.readAll();
  const items = itemsOf(read);
  const transactions = entitiesOf<Transaction>(read.state, 'transaction');
  const events: NewEvent[] = [];
  const gone = new Set<string>();
  for (const id of new Set(ids)) {
    const item = items.get(id);
    if (!item || item.status !== 'accepted') throw new LedgerInputError(`no accepted review row with id ${id}`, 404);
    for (const t of bookedBy(item, transactions)) gone.add(t.id);
    events.push(put('reviewItem', { ...item, status: 'pending', decidedAt: null, transactionIds: [] }));
  }
  await store.append([...[...gone].map((id) => ({ entity: 'transaction' as const, op: 'delete' as const, payload: { id } })), ...events]);
  return { rows: events.length, transactions: gone.size };
}

/** Brings skipped rows (and dismissed warnings) back to the queue. */
export async function restoreSkipped(store: FinanceStoreApi, ids: readonly string[]): Promise<number> {
  if (!Array.isArray(ids) || !ids.length) throw new LedgerInputError('choose at least one row');
  const read = await store.readAll();
  const items = itemsOf(read);
  const events: NewEvent[] = [];
  for (const id of new Set(ids)) {
    const item = items.get(id);
    if (!item || item.status !== 'skipped') throw new LedgerInputError(`no skipped review row with id ${id}`, 404);
    events.push(put('reviewItem', { ...item, status: item.parsed ? 'pending' : 'warning', decidedAt: null }));
  }
  await store.append(events);
  return events.length;
}

/** Rows already decided, newest decision first: what "Accepted" and "Skipped" on the review page list. */
export function decidedItems(read: ReadResult, status: 'accepted' | 'skipped', limit = 500): ReviewItem[] {
  return entitiesOf<ReviewItem>(read.state, 'reviewItem')
    .filter((i) => i.status === status)
    .sort((a, b) => ((a.decidedAt ?? '') < (b.decidedAt ?? '') ? 1 : (a.decidedAt ?? '') > (b.decidedAt ?? '') ? -1 : a.id < b.id ? -1 : 1))
    .slice(0, limit);
}

export interface SplitPart {
  amount?: unknown;
  categoryId?: unknown;
  payee?: unknown;
  note?: unknown;
}

/**
 * Books one alert as several transactions (a purchase and its fee, say).
 * The parts must add up to the alert's amount exactly, else the save is
 * refused with the difference. A pending row is accepted by it; an accepted
 * row has its transactions replaced. One append.
 */
export async function splitItem(
  store: FinanceStoreApi,
  id: string,
  parts: readonly SplitPart[],
  edit: ItemEdit = {},
  now: () => Date = () => new Date(),
): Promise<{ transactions: number }> {
  if (!Array.isArray(parts) || parts.length < 2) throw new LedgerInputError('a split needs at least two parts');
  if (parts.length > 20) throw new LedgerInputError('at most 20 parts');
  const read = await store.readAll();
  const queue = queueOf(read);
  const item0 = itemsOf(read).get(id);
  if (!item0 || (item0.status !== 'pending' && item0.status !== 'accepted')) throw new LedgerInputError(`no pending or accepted review row with id ${id}`, 404);
  const { view } = queue;
  const row = queue.rows.find((r) => r.item.id === id);
  const item = applyEdit(item0, edit, view);
  const where = `${item.date ?? 'undated'} ${item.payee || INSTITUTION_LABELS[item.institution]}`;
  const booked = item0.status === 'accepted' ? bookedBy(item0, view.ledger.transactions) : [];
  const accountId = item.accountId ?? row?.match.accountId ?? booked[0]?.accountId ?? null;
  if (!accountId) throw new LedgerInputError(`${where}: choose or create the account first`);
  if (item.amountMinor === null) throw new LedgerInputError(`${where}: enter the amount in BDT first`);
  if (!item.date || !item.direction) throw new LedgerInputError(`${where}: the row has no date or direction`);
  const cats = view.ledger.categories;
  const built = parts.map((p, i) => {
    const amountMinor = amountInput(p.amount, `part ${i + 1} amount`);
    let categoryId: string | null = null;
    if (p.categoryId !== undefined && p.categoryId !== null && p.categoryId !== '') {
      if (typeof p.categoryId !== 'string' || !cats.some((c) => c.id === p.categoryId)) throw new LedgerInputError(`part ${i + 1}: category does not exist`);
      categoryId = p.categoryId;
    }
    const category = categoryId ? cats.find((c) => c.id === categoryId) : undefined;
    try {
      checkCategoryFits(category, item.direction!, category?.kind === 'transfer');
    } catch (err) {
      throw new LedgerInputError(`part ${i + 1}: ${(err as Error).message}`);
    }
    return { amountMinor, categoryId, payee: str(p.payee, 'payee', 120) || item.payee, note: str(p.note, 'note', 500) };
  });
  const total = built.reduce((s, p) => s + p.amountMinor, 0);
  if (total !== item.amountMinor) {
    const diff = item.amountMinor - total;
    throw new LedgerInputError(
      `the parts add up to ${formatMoney(total)} but the alert is ${formatMoney(item.amountMinor)}: ${diff > 0 ? `${formatMoney(diff)} still to place` : `${formatMoney(-diff)} too much`}`,
    );
  }
  const txs: Transaction[] = built.map((p, i) => ({
    id: newId('tx'),
    date: item.date!,
    time: item.time,
    accountId,
    amountMinor: p.amountMinor,
    direction: item.direction!,
    categoryId: p.categoryId,
    payee: p.payee,
    note: p.note,
    channel: item.parsed?.channel ?? null,
    transferId: null,
    source: 'alert',
    sourceRef: i === 0 ? item.sourceRef : `${item.sourceRef}#part-${i + 1}`,
    tags: [],
  }));
  await store.append([
    ...seedCategories(view),
    ...booked.map((t) => ({ entity: 'transaction' as const, op: 'delete' as const, payload: { id: t.id } })),
    ...txs.map((t) => put('transaction', t)),
    put('reviewItem', { ...item, accountId, status: 'accepted', decidedAt: nowIso(now), transactionIds: txs.map((t) => t.id) }),
  ]);
  return { transactions: txs.length };
}
