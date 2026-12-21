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
import { alertSettingsEvent, alertSettingsOf, type AlertSettings } from './settings.js';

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
  /**
   * Set when the row was linked to a transaction entered by hand rather than
   * booked: that transaction carries the row's sourceRef and nothing new was
   * written. Sending the row back unlinks it instead of deleting it.
   */
  linked?: boolean;
  /**
   * Gmail message ids of other alerts about the same money, merged into this
   * row (a card payment confirmation merged into the account debit alert), so
   * none of them is queued again.
   */
  otherRefs?: string[];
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
  upension: /universal\s*pension|upension|pension\s*authority/i,
};

export const INSTITUTION_LABELS: Record<Institution, string> = {
  brac: 'BRAC Bank',
  scb: 'Standard Chartered',
  mtb: 'Mutual Trust Bank',
  city: 'City Bank',
  ebl: 'Eastern Bank',
  upension: 'Universal Pension',
};

/** Accounts carry `alertKeys` ("<institution>:<tail>") once Kuntal maps an alert to them. */
export type MatchableAccount = Account & { alertKeys?: string[] };

export function alertKey(institution: Institution, tail: string): string {
  return `${institution}:${tail}`;
}

export interface AccountMatch {
  accountId: string | null;
  /** `setting`: the pension funding account; `no-funding`: a pension receipt while that setting is unset. */
  reason: 'mapped' | 'matched' | 'chosen' | 'none' | 'several' | 'no-number' | 'setting' | 'no-funding';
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

/** A pension receipt is paid from the funding account in the settings, never a guess. */
export function matchPensionFunding(settings: AlertSettings, accounts: readonly Account[]): AccountMatch {
  const id = settings.pensionFundingAccountId ?? null;
  if (id && accounts.some((a) => a.id === id)) return { accountId: id, reason: 'setting' };
  return { accountId: null, reason: 'no-funding' };
}

export const PENSION_ACCOUNT_NAME = 'Universal Pension';
/** The scheme opened on 2023-08-17; an account created for it opens then, so every contribution counts in its balance. */
export const PENSION_ACCOUNT_OPENING = '2023-08-17';

/** The Universal Pension account, when there is one: an investment account with that name. */
export function pensionAccountOf(accounts: readonly Account[]): Account | null {
  const found = accounts.filter((a) => a.kind === 'investment' && a.archived !== true && /universal\s*pension/i.test(a.name));
  return found.length === 1 ? found[0] : null;
}

function isPensionRow(item: Pick<ReviewItem, 'institution'>): boolean {
  return item.institution === 'upension';
}

// ---------------------------------------------------------------------------
// Suggestions
// ---------------------------------------------------------------------------

const FEES_CATEGORY_ID = 'cat-expense-fees-and-charges';

/** The expense category a cash withdrawal is suggested; made on the first accept that needs it. */
export const CASH_CATEGORY: Readonly<Category> = Object.freeze({ id: 'cat-expense-cash', name: 'Cash', kind: 'expense' as const, parentId: null });

/**
 * Where the Cash category stands: an expense category named "Cash" to use;
 * none yet and never made, so the first accept makes it; or made once and
 * since renamed or deleted, when nothing is suggested and nothing recreates it.
 */
export interface CashCategory {
  categoryId: string | null;
  /** True when the suggestion names CASH_CATEGORY, which the first accept creates. */
  create: boolean;
}

export function cashCategoryOf(read: ReadResult, categories: readonly Category[]): CashCategory {
  const named = categories.find((c) => c.kind === 'expense' && c.name.trim().toLowerCase() === 'cash');
  if (named) return { categoryId: named.id, create: false };
  const madeBefore = read.events.some((e) => e.entity === 'category' && e.payload.id === CASH_CATEGORY.id);
  if (madeBefore || categories.some((c) => c.id === CASH_CATEGORY.id)) return { categoryId: null, create: false };
  return { categoryId: CASH_CATEGORY.id, create: true };
}

function isCashWithdrawal(item: ReviewItem): boolean {
  return item.kind === 'expense' && item.direction === 'out' && item.parsed?.channel === 'cash';
}
const TRANSFER_WORDS = /\bbkash\b|\bnagad\b|\brocket\b|card (bill )?payment|credit card payment|own account/i;

export interface Suggestion {
  categoryId: string | null;
  because: 'transfer' | 'fee' | 'rule' | 'keyword' | 'cash' | null;
  ruleId: string | null;
}

/** A category suggestion; Kuntal confirms it on the review screen. */
export function suggestCategory(item: ReviewItem, rules: readonly Rule[], categories: readonly Category[], cashCategoryId: string | null = null): Suggestion {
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
  if (isCashWithdrawal(item)) return { categoryId: cashCategoryId, because: cashCategoryId ? 'cash' : null, ruleId: null };
  if (TRANSFER_WORDS.test(text) && has(TRANSFER_CATEGORY_ID)) return { categoryId: TRANSFER_CATEGORY_ID, because: 'keyword', ruleId: null };
  return { categoryId: null, because: null, ruleId: null };
}

// ---------------------------------------------------------------------------
// Duplicates
// ---------------------------------------------------------------------------

/**
 * A manual transaction with the same account, date, amount and payee (either
 * payee may be blank). One already linked to an alert (it carries a
 * sourceRef) is not offered again.
 */
export function likelyDuplicate(item: ReviewItem, accountId: string | null, transactions: readonly Transaction[]): Transaction | null {
  if (!accountId || item.amountMinor === null || !item.date) return null;
  const payee = item.payee.trim().toLowerCase();
  return (
    transactions.find(
      (t) =>
        t.source === 'manual' &&
        !t.sourceRef &&
        t.accountId === accountId &&
        t.date === item.date &&
        t.amountMinor === item.amountMinor &&
        t.direction === item.direction &&
        (!payee || !t.payee.trim() || t.payee.trim().toLowerCase() === payee),
    ) ?? null
  );
}

function looksLikePension(t: Transaction): boolean {
  return t.categoryId === TRANSFER_CATEGORY_ID || t.tags.some((tag) => /pension/i.test(tag)) || /pension/i.test(`${t.payee} ${t.note}`);
}

/**
 * A pension receipt entered by hand already: a manual transaction of the same
 * date and amount, either paid in to the Universal Pension account, or a
 * one-leg transfer out (transfer category, a pension tag, or "pension" in its
 * payee or note) from the funding account (from any account while the
 * funding account is not set). One already linked is not offered again.
 */
export function pensionDuplicate(
  item: ReviewItem,
  fundingAccountId: string | null,
  pensionAccountId: string | null,
  transactions: readonly Transaction[],
): Transaction | null {
  if (item.amountMinor === null || !item.date) return null;
  return (
    transactions.find(
      (t) =>
        t.source === 'manual' &&
        !t.sourceRef &&
        t.date === item.date &&
        t.amountMinor === item.amountMinor &&
        ((pensionAccountId !== null && t.accountId === pensionAccountId && t.direction === 'in') ||
          (t.direction === 'out' && (fundingAccountId === null || t.accountId === fundingAccountId) && t.accountId !== pensionAccountId && looksLikePension(t))),
    ) ?? null
  );
}

/** The Standard Chartered senders that report the same card payment twice: the account debit alert, and the card payment confirmation. */
export const SCB_ACCOUNT_ALERTS = 'scb';
export const SCB_CARD_PAYMENTS = 'scb-card-payment';

/** Another row about the same money: today, a card payment confirmation and the account debit alert for it. */
export interface PairedRow {
  itemId: string;
  status: ReviewStatus;
  date: string;
  description: string;
}

function daysBetween(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
}

/**
 * For a Standard Chartered card payment confirmation, the account debit alert
 * of the same payment, and the other way round: same account number tail,
 * same amount, out, within a day. Skipped rows are not paired.
 */
export function pairedRow(item: ReviewItem, items: readonly ReviewItem[]): PairedRow | null {
  const other = item.senderId === SCB_CARD_PAYMENTS ? SCB_ACCOUNT_ALERTS : item.senderId === SCB_ACCOUNT_ALERTS ? SCB_CARD_PAYMENTS : null;
  const tail = item.parsed?.accountTail ?? null;
  if (!other || !tail || item.amountMinor === null || !item.date || item.direction !== 'out' || item.parsed?.accountType !== 'bank') return null;
  if (item.otherRefs?.length) return null;
  const hit = items.find(
    (i) =>
      i.senderId === other &&
      !i.otherRefs?.length &&
      i.id !== item.id &&
      (i.status === 'pending' || i.status === 'accepted') &&
      i.parsed?.accountTail === tail &&
      i.parsed?.accountType === 'bank' &&
      i.direction === 'out' &&
      i.amountMinor === item.amountMinor &&
      i.date !== null &&
      daysBetween(i.date, item.date!) <= 1,
  );
  return hit ? { itemId: hit.id, status: hit.status, date: hit.date!, description: hit.parsed?.description ?? '' } : null;
}

function otherCardSender(item: ReviewItem): string | null {
  return item.senderId === SCB_CARD_PAYMENTS ? SCB_ACCOUNT_ALERTS : item.senderId === SCB_ACCOUNT_ALERTS ? SCB_CARD_PAYMENTS : null;
}

/** The same card payment seen by both senders: same account tail, bank, out, same amount, same Asia/Dhaka day. */
function sameCardPayment(a: ReviewItem, b: ReviewItem): boolean {
  return (
    a.id !== b.id &&
    a.parsed?.accountType === 'bank' &&
    b.parsed?.accountType === 'bank' &&
    a.parsed.accountTail !== null &&
    a.parsed.accountTail === b.parsed.accountTail &&
    a.direction === 'out' &&
    b.direction === 'out' &&
    a.amountMinor !== null &&
    a.amountMinor === b.amountMinor &&
    a.date !== null &&
    a.date === b.date
  );
}

export type CardPaymentMerge =
  | { kind: 'none' }
  /** The other alert was already accepted: it is left as booked, only noting this message so it is never queued. */
  | { kind: 'already'; update: ReviewItem }
  /** One row in place of both: `keep` is put, `remove` (a row queued earlier) is deleted. */
  | { kind: 'merged'; keep: ReviewItem; remove: string | null };

/**
 * A Standard Chartered card payment confirmation and the account debit alert
 * for the same payment become one row: the debit alert's, as a transfer to
 * the card, carrying the confirmation's message id in `otherRefs`. Only when
 * exactly one row of the other sender fits and nothing else of this sender
 * fits it; any other case is left for the review screen to pair.
 */
export function mergeCardPayment(item: ReviewItem, items: Iterable<ReviewItem>): CardPaymentMerge {
  const other = otherCardSender(item);
  if (!other || item.status !== 'pending') return { kind: 'none' };
  const live = [...items].filter((i) => (i.status === 'pending' || i.status === 'accepted') && !i.otherRefs?.length);
  const fits = live.filter((i) => i.senderId === other && sameCardPayment(item, i));
  if (fits.length !== 1) return { kind: 'none' };
  const match = fits[0];
  const rivals = live.filter((i) => i.senderId === item.senderId && i.id !== item.id && sameCardPayment(match, i));
  if (rivals.length) return { kind: 'none' };
  if (match.status === 'accepted') return { kind: 'already', update: { ...match, otherRefs: [...(match.otherRefs ?? []), item.messageId] } };
  const [debit, confirmation] = item.senderId === SCB_ACCOUNT_ALERTS ? [item, match] : [match, item];
  const untouchedPayee = debit.payee === (debit.parsed?.payee ?? '');
  const keep: ReviewItem = {
    ...debit,
    kind: 'transfer',
    payee: untouchedPayee ? confirmation.payee : debit.payee,
    parsed: debit.parsed && {
      ...debit.parsed,
      kind: 'transfer',
      payee: confirmation.parsed?.payee ?? debit.parsed.payee,
      counterpartTail: confirmation.parsed?.counterpartTail ?? null,
      description: 'Credit card payment',
    },
    warnings: [...new Set([...debit.warnings, ...confirmation.warnings])],
    otherRefs: [confirmation.messageId],
  };
  return { kind: 'merged', keep, remove: match === confirmation ? confirmation.id : null };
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
  /** Another alert row about the same money (a card payment reported twice): keep one. */
  pairedWith: PairedRow | null;
}

export interface AlertQueue {
  view: LedgerView;
  cash: CashCategory;
  rows: QueueRow[];
  warnings: ReviewItem[];
  rules: Rule[];
  counts: { pending: number; warnings: number; accepted: number; skipped: number };
}

export function queueOf(read: ReadResult): AlertQueue {
  const view = ledgerOf(read);
  const settings = alertSettingsOf(read);
  const items = entitiesOf<ReviewItem>(read.state, 'reviewItem');
  const rules = entitiesOf<Rule>(read.state, 'rule');
  const accounts = view.ledger.accounts as MatchableAccount[];
  const pensionAccount = pensionAccountOf(accounts);
  const cash = cashCategoryOf(read, view.ledger.categories);
  const rows = items
    .filter((i) => i.status === 'pending')
    .map((item) => {
      const pension = isPensionRow(item);
      const match: AccountMatch = item.accountId
        ? { accountId: item.accountId, reason: 'chosen' }
        : pension
          ? matchPensionFunding(settings, accounts)
          : matchAccount(item, accounts);
      const accountId = item.accountId ?? match.accountId;
      const pairedWith = pairedRow(item, items);
      let suggestion = suggestCategory(item, rules, view.ledger.categories, cash.categoryId);
      // An account debit that a card payment confirmation explains is a transfer to the card, not spending.
      if (pairedWith && item.senderId === SCB_ACCOUNT_ALERTS && item.categoryId === null && view.ledger.categories.some((c) => c.id === TRANSFER_CATEGORY_ID)) {
        suggestion = { categoryId: TRANSFER_CATEGORY_ID, because: 'transfer', ruleId: null };
      }
      return {
        item,
        match,
        accountId,
        suggestion,
        categoryId: item.categoryId ?? suggestion.categoryId,
        duplicateOf: pension
          ? pensionDuplicate(item, accountId, pensionAccount?.id ?? null, view.ledger.transactions)
          : likelyDuplicate(item, accountId, view.ledger.transactions),
        pairedWith,
      };
    })
    .sort((a, b) => ((a.item.date ?? '') < (b.item.date ?? '') ? 1 : (a.item.date ?? '') > (b.item.date ?? '') ? -1 : a.item.id < b.item.id ? -1 : 1));
  return {
    view,
    cash,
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
function applyEdit(item: ReviewItem, edit: ItemEdit, view: LedgerView, creatable: readonly string[] = []): ReviewItem {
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
    else if (typeof edit.categoryId !== 'string' || !(view.ledger.categories.some((c) => c.id === edit.categoryId) || creatable.includes(edit.categoryId))) {
      throw new LedgerInputError('category does not exist');
    } else next.categoryId = edit.categoryId;
  }
  return next;
}

/** Category ids an accept may use before they exist: the Cash category, until it is first made. */
function creatableOf(queue: AlertQueue): string[] {
  return queue.cash.create ? [CASH_CATEGORY.id] : [];
}

function pendingOrThrow(queue: AlertQueue, id: string): QueueRow {
  const row = queue.rows.find((r) => r.item.id === id);
  if (row) return row;
  throw new LedgerInputError(`no pending review item with id ${id}`, 404);
}

/** Saves edits to pending items without deciding them. */
export async function editItems(store: FinanceStoreApi, edits: Record<string, ItemEdit>): Promise<number> {
  const queue = await readQueue(store);
  const events = Object.entries(edits).map(([id, edit]) => put('reviewItem', applyEdit(pendingOrThrow(queue, id).item, edit, queue.view, creatableOf(queue))));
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
  // A pension receipt booked as a transfer lands in the Universal Pension account, made on first use.
  let pensionAccountId = pensionAccountOf(view.ledger.accounts)?.id ?? null;
  const pensionAccountFor = (): string => {
    if (pensionAccountId) return pensionAccountId;
    const account = buildAccount({ name: PENSION_ACCOUNT_NAME, institution: 'National Pension Authority', kind: 'investment', openingDate: PENSION_ACCOUNT_OPENING });
    events.push(put('account', account));
    pensionAccountId = account.id;
    return account.id;
  };
  const result: DecisionResult = { accepted: 0, skipped: 0, transactions: 0, alreadyBooked: 0 };
  const at = nowIso(now);
  let cashMade = false;
  for (const id of new Set(ids)) {
    const row = pendingOrThrow(queue, id);
    const item = applyEdit(row.item, edits[id] ?? {}, view, creatableOf(queue));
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
    let category = categoryId ? cats.find((c) => c.id === categoryId) : undefined;
    if (!category && categoryId === CASH_CATEGORY.id && queue.cash.create) {
      // Made once, by the first accept that uses it.
      category = { ...CASH_CATEGORY };
      if (!cashMade) events.push(put('category', category));
      cashMade = true;
    }
    const transfer = category?.kind === 'transfer';
    try {
      checkCategoryFits(category, item.direction, transfer);
    } catch (err) {
      throw new LedgerInputError(`${where}: ${(err as Error).message}`);
    }
    if (isPensionRow(item) && transfer && !item.toAccountId && item.direction === 'out') item.toAccountId = pensionAccountFor();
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

/**
 * "Link to existing": the pending row is the same money as a transaction
 * entered by hand. That transaction is stamped with the row's sourceRef (the
 * Gmail message id), the row is marked accepted, and nothing new is booked,
 * so a later sync finds the message already booked and queues nothing. Only
 * a manual transaction with no sourceRef and the row's amount can be linked.
 */
export async function linkToExisting(
  store: FinanceStoreApi,
  itemId: string,
  transactionId: string,
  now: () => Date = () => new Date(),
): Promise<{ linked: number }> {
  const queue = await readQueue(store);
  const row = pendingOrThrow(queue, itemId);
  const tx = queue.view.ledger.transactions.find((t) => t.id === transactionId);
  if (!tx) throw new LedgerInputError(`no transaction with id ${transactionId}`, 404);
  if (tx.source !== 'manual' || tx.sourceRef) throw new LedgerInputError('only a transaction entered by hand, not yet linked to an alert, can be linked');
  if (row.item.amountMinor !== null && tx.amountMinor !== row.item.amountMinor) {
    throw new LedgerInputError(`the amounts differ: the alert is ${formatMoney(row.item.amountMinor)}, the transaction ${formatMoney(tx.amountMinor)}`);
  }
  await store.append([
    put('transaction', { ...tx, sourceRef: row.item.sourceRef }),
    put('reviewItem', { ...row.item, status: 'accepted', decidedAt: nowIso(now), transactionIds: [tx.id], linked: true }),
  ]);
  return { linked: 1 };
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
  const read = await store.readAll();
  const queue = queueOf(read);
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
  // A pension receipt has no account number to remember: the choice becomes the shared pension funding account.
  if (isPensionRow(row.item)) events.push(alertSettingsEvent(read, { pensionFundingAccountId: accountId }));
  await store.append(events);
  return same.length;
}

/** Creates an account for an alert's number, mapped to it. */
export async function createAccountForItem(
  store: FinanceStoreApi,
  itemId: string,
  input: Parameters<typeof buildAccount>[0],
): Promise<string> {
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
    if (item.linked) {
      // Linked to a transaction entered by hand: unlink it, never delete it.
      for (const t of transactions) {
        if (item.transactionIds.includes(t.id) && t.sourceRef === item.sourceRef) events.push(put('transaction', { ...t, sourceRef: null }));
      }
    } else for (const t of bookedBy(item, transactions)) gone.add(t.id);
    events.push(put('reviewItem', { ...item, status: 'pending', decidedAt: null, transactionIds: [], linked: false }));
  }
  await store.append([...[...gone].map((id) => ({ entity: 'transaction' as const, op: 'delete' as const, payload: { id } })), ...events]);
  return { rows: new Set(ids).size, transactions: gone.size };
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
