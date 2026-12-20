/**
 * The ledger on the finance store. Accounts, categories and transactions are
 * `account`, `category` and `transaction` entities; every add, edit and
 * delete is an event, so it survives a cache rebuild and reaches every device.
 *
 * Default categories are shown before anything is written. The first ledger
 * write of a store that has never held a category event writes them too,
 * under their fixed ids, so devices converge on one set.
 */

import type { EventPayload, NewEvent } from '../store/events.js';
import { entitiesOf } from '../store/events.js';
import type { FinanceStoreApi, ReadResult } from '../store/store.js';
import {
  DEFAULT_CATEGORIES,
  LedgerInputError,
  buildAccount,
  buildCategory,
  buildTransaction,
  buildTransfer,
  checkCategoryFits,
  TRANSFER_CATEGORY_ID,
  type Account,
  type AccountInput,
  type Category,
  type CategoryInput,
  type Transaction,
  type TransactionInput,
  type TransferInput,
} from './model.js';
import type { Ledger } from './reports.js';

export interface LedgerView {
  ledger: Ledger;
  /** False while the categories shown are the unwritten defaults. */
  categoriesSaved: boolean;
  read: ReadResult;
}

export function ledgerOf(read: ReadResult): LedgerView {
  const categoriesSaved = read.events.some((e) => e.entity === 'category');
  return {
    ledger: {
      accounts: entitiesOf<Account>(read.state, 'account'),
      categories: categoriesSaved ? entitiesOf<Category>(read.state, 'category') : DEFAULT_CATEGORIES.map((c) => ({ ...c })),
      transactions: entitiesOf<Transaction>(read.state, 'transaction'),
    },
    categoriesSaved,
    read,
  };
}

export async function readLedger(store: FinanceStoreApi): Promise<LedgerView> {
  return ledgerOf(await store.readAll());
}

function put(entity: NewEvent['entity'], payload: object): NewEvent {
  return { entity, op: 'put', payload: payload as EventPayload };
}

function del(entity: NewEvent['entity'], id: string): NewEvent {
  return { entity, op: 'delete', payload: { id } };
}

/** Appends `events`, preceded by the default categories when none were ever written. */
async function write(store: FinanceStoreApi, view: LedgerView, events: NewEvent[]): Promise<void> {
  const seed = view.categoriesSaved ? [] : DEFAULT_CATEGORIES.map((c) => put('category', c));
  await store.append([...seed, ...events]);
}

function notFound(what: string, id: string): LedgerInputError {
  return new LedgerInputError(`no ${what} with id ${id}`, 404);
}

function refs(view: LedgerView) {
  return { accounts: view.ledger.accounts, categories: view.ledger.categories };
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

export async function addAccount(store: FinanceStoreApi, input: AccountInput): Promise<Account> {
  const view = await readLedger(store);
  const account = buildAccount(input);
  await write(store, view, [put('account', account)]);
  return account;
}

export async function updateAccount(store: FinanceStoreApi, id: string, input: AccountInput): Promise<Account> {
  const view = await readLedger(store);
  const current = view.ledger.accounts.find((a) => a.id === id) as (Account & { alertKeys?: string[] }) | undefined;
  if (!current) throw notFound('account', id);
  // Alert numbers mapped to this account on the review screen stay with it, and so does an archive.
  const account = {
    ...buildAccount(input, id),
    ...(current.alertKeys?.length ? { alertKeys: current.alertKeys } : {}),
    ...(current.archived ? { archived: true } : {}),
  };
  await write(store, view, [put('account', account)]);
  return account;
}

export async function deleteAccount(store: FinanceStoreApi, id: string): Promise<void> {
  const view = await readLedger(store);
  if (!view.ledger.accounts.some((a) => a.id === id)) throw notFound('account', id);
  const used = view.ledger.transactions.filter((t) => t.accountId === id).length;
  if (used) throw new LedgerInputError(`${used} transactions use this account; move them to another account or archive it`, 409);
  await write(store, view, [del('account', id)]);
}

/** Archives an account (hidden from pickers, kept in balances and reports), or brings it back. */
export async function archiveAccount(store: FinanceStoreApi, id: string, archived: boolean): Promise<Account> {
  const view = await readLedger(store);
  const current = view.ledger.accounts.find((a) => a.id === id);
  if (!current) throw notFound('account', id);
  const { archived: _was, ...rest } = current;
  const account: Account = archived ? { ...rest, archived: true } : rest;
  await write(store, view, [put('account', account)]);
  return account;
}

/**
 * Moves every transaction of an account to another account, then deletes
 * the account, in one append. A transfer leg that would land on the account
 * of its other leg is refused.
 */
export async function deleteAccountMovingTo(store: FinanceStoreApi, id: string, toId: string): Promise<number> {
  const view = await readLedger(store);
  if (!view.ledger.accounts.some((a) => a.id === id)) throw notFound('account', id);
  if (!toId || toId === id) throw new LedgerInputError('choose another account to move the transactions to');
  if (!view.ledger.accounts.some((a) => a.id === toId)) throw new LedgerInputError('the account to move to does not exist');
  const moving = view.ledger.transactions.filter((t) => t.accountId === id);
  for (const tx of moving) {
    if (tx.transferId && view.ledger.transactions.some((o) => o.transferId === tx.transferId && o.id !== tx.id && o.accountId === toId)) {
      throw new LedgerInputError(`${tx.date}: a transfer between these two accounts cannot be moved onto one account; delete it first`, 409);
    }
  }
  await write(store, view, [...moving.map((t) => put('transaction', { ...t, accountId: toId })), del('account', id)]);
  return moving.length;
}

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------

export async function addCategory(store: FinanceStoreApi, input: CategoryInput): Promise<Category> {
  const view = await readLedger(store);
  const category = buildCategory(input, view.ledger.categories);
  await write(store, view, [put('category', category)]);
  return category;
}

export async function updateCategory(store: FinanceStoreApi, id: string, input: CategoryInput): Promise<Category> {
  const view = await readLedger(store);
  const current = view.ledger.categories.find((c) => c.id === id);
  if (!current) throw notFound('category', id);
  const category = buildCategory(input, view.ledger.categories, id);
  if (category.kind !== current.kind) {
    if (view.ledger.categories.some((c) => c.parentId === id)) {
      throw new LedgerInputError('this category has sub-categories; change their kind first', 409);
    }
    for (const tx of view.ledger.transactions.filter((t) => t.categoryId === id)) {
      checkCategoryFits(category, tx.direction, Boolean(tx.transferId));
    }
  }
  await write(store, view, [put('category', category)]);
  return category;
}

export async function deleteCategory(store: FinanceStoreApi, id: string): Promise<void> {
  const view = await readLedger(store);
  if (!view.ledger.categories.some((c) => c.id === id)) throw notFound('category', id);
  if (view.ledger.categories.some((c) => c.parentId === id)) throw new LedgerInputError('this category has sub-categories; delete or move them first', 409);
  const used = view.ledger.transactions.filter((t) => t.categoryId === id).length;
  if (used) throw new LedgerInputError(`${used} transactions use this category; recategorise them first`, 409);
  await write(store, view, [del('category', id)]);
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

export type NewTransactionInput =
  | ({ type: 'expense' | 'income' } & TransactionInput)
  | ({ type: 'transfer' } & TransferInput);

/** Adds an expense, an income, or a transfer (one or two legs). */
export async function addTransaction(store: FinanceStoreApi, input: NewTransactionInput): Promise<Transaction[]> {
  const view = await readLedger(store);
  let rows: Transaction[];
  if (input.type === 'transfer') rows = buildTransfer(input, refs(view));
  else if (input.type === 'expense' || input.type === 'income') {
    rows = [buildTransaction({ ...input, direction: input.type === 'income' ? 'in' : 'out' }, refs(view))];
  } else throw new LedgerInputError('type must be one of expense, income, transfer');
  await write(store, view, rows.map((t) => put('transaction', t)));
  return rows;
}

function legsOf(view: LedgerView, tx: Transaction): Transaction[] {
  if (!tx.transferId) return [tx];
  return view.ledger.transactions.filter((t) => t.transferId === tx.transferId);
}

/**
 * Edits a transaction. For a transfer, the shared fields (date, time, amount,
 * category, payee, note, channel, tags) change on every leg; the account
 * changes on the edited leg only.
 */
export async function updateTransaction(store: FinanceStoreApi, id: string, input: TransactionInput): Promise<Transaction[]> {
  const view = await readLedger(store);
  const current = view.ledger.transactions.find((t) => t.id === id);
  if (!current) throw notFound('transaction', id);
  const edited = buildTransaction(input, refs(view), current);
  const rows = legsOf(view, current).map((leg) => {
    if (leg.id === id) return edited;
    const { id: _i, accountId: _a, direction: _d, transferId: _t, source: _s, sourceRef: _r, ...shared } = edited;
    return { ...leg, ...shared };
  });
  const accounts = new Set(rows.map((r) => r.accountId));
  if (rows.length > 1 && accounts.size < rows.length) throw new LedgerInputError('a transfer needs two different accounts');
  await write(store, view, rows.map((t) => put('transaction', t)));
  return rows;
}

/** Deletes a transaction; a transfer goes with all its legs. */
export async function deleteTransaction(store: FinanceStoreApi, id: string): Promise<number> {
  const view = await readLedger(store);
  const current = view.ledger.transactions.find((t) => t.id === id);
  if (!current) throw notFound('transaction', id);
  const legs = legsOf(view, current);
  await write(store, view, legs.map((t) => del('transaction', t.id)));
  return legs.length;
}

export const TRANSACTION_KINDS = ['expense', 'income', 'transfer'] as const;
export type TransactionKind = (typeof TRANSACTION_KINDS)[number];

export interface BulkChange {
  categoryId?: unknown;
  accountId?: unknown;
  kind?: unknown;
  date?: unknown;
}

const MAX_BULK = 5000;

function bulkIds(ids: readonly string[]): string[] {
  if (!Array.isArray(ids) || !ids.length) throw new LedgerInputError('choose at least one transaction');
  if (ids.some((id) => typeof id !== 'string')) throw new LedgerInputError('ids must be transaction ids');
  const unique = [...new Set(ids)];
  if (unique.length > MAX_BULK) throw new LedgerInputError(`at most ${MAX_BULK} transactions at once`);
  return unique;
}

/**
 * Changes category, account, kind or date on many transactions in one
 * append: one event per changed transaction, so one undo reverts it all.
 * A date or category change on a transfer leg changes its other leg too;
 * an account change moves the chosen leg only; a transfer leg's kind cannot
 * change. All or nothing: one row that does not fit refuses the request.
 */
export async function bulkUpdateTransactions(store: FinanceStoreApi, ids: readonly string[], change: BulkChange): Promise<number> {
  const wanted = bulkIds(ids);
  const view = await readLedger(store);
  const has = (k: keyof BulkChange) => change[k] !== undefined && change[k] !== '';
  if (change.categoryId === undefined && !has('accountId') && !has('kind') && !has('date')) throw new LedgerInputError('choose what to change');
  let categoryId: string | null | undefined;
  if (change.categoryId !== undefined) {
    if (change.categoryId === null || change.categoryId === '') categoryId = null;
    else if (typeof change.categoryId !== 'string' || !view.ledger.categories.some((c) => c.id === change.categoryId)) {
      throw new LedgerInputError('category does not exist');
    } else categoryId = change.categoryId;
  }
  let accountId: string | undefined;
  if (has('accountId')) {
    if (typeof change.accountId !== 'string' || !view.ledger.accounts.some((a) => a.id === change.accountId)) throw new LedgerInputError('account does not exist');
    accountId = change.accountId;
  }
  let kind: TransactionKind | undefined;
  if (has('kind')) {
    if (typeof change.kind !== 'string' || !(TRANSACTION_KINDS as readonly string[]).includes(change.kind)) {
      throw new LedgerInputError(`kind must be one of ${TRANSACTION_KINDS.join(', ')}`);
    }
    kind = change.kind as TransactionKind;
  }
  let date: string | undefined;
  if (has('date')) {
    if (typeof change.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(change.date) || Number.isNaN(Date.parse(`${change.date}T00:00:00Z`))) {
      throw new LedgerInputError('date must be a date, YYYY-MM-DD');
    }
    date = change.date;
  }
  const cats = new Map(view.ledger.categories.map((c) => [c.id, c]));
  const byId = new Map(view.ledger.transactions.map((t) => [t.id, t]));
  const next = new Map<string, Transaction>();
  const get = (t: Transaction) => next.get(t.id) ?? t;
  for (const id of wanted) {
    const tx = byId.get(id);
    if (!tx) throw notFound('transaction', id);
    const where = `${tx.date} ${tx.payee || 'transaction'}`;
    const legs = legsOf(view, tx);
    const row = { ...get(tx) };
    if (kind) {
      if (tx.transferId) {
        if (kind !== 'transfer') throw new LedgerInputError(`${where}: a transfer between two own accounts keeps its kind; delete it and add it again`);
      } else if (kind === 'transfer') {
        row.categoryId = cats.has(TRANSFER_CATEGORY_ID) ? TRANSFER_CATEGORY_ID : row.categoryId;
      } else {
        row.direction = kind === 'income' ? 'in' : 'out';
        const c = row.categoryId ? cats.get(row.categoryId) : undefined;
        if (c && c.kind !== kind) row.categoryId = null;
      }
    }
    if (categoryId !== undefined) row.categoryId = categoryId;
    if (accountId) {
      if (tx.transferId && legs.some((l) => l.id !== tx.id && get(l).accountId === accountId)) {
        throw new LedgerInputError(`${where}: a transfer needs two different accounts`);
      }
      row.accountId = accountId;
    }
    if (date) row.date = date;
    try {
      checkCategoryFits(row.categoryId ? cats.get(row.categoryId) : undefined, row.direction, Boolean(row.transferId));
    } catch (err) {
      throw new LedgerInputError(`${where}: ${(err as Error).message}`);
    }
    next.set(tx.id, row);
    // Shared fields follow on the other leg of a transfer.
    for (const leg of legs) {
      if (leg.id === tx.id) continue;
      const other = { ...get(leg) };
      if (date) other.date = date;
      if (categoryId !== undefined) other.categoryId = categoryId;
      next.set(leg.id, other);
    }
  }
  const changed = [...next.values()].filter((t) => JSON.stringify(t) !== JSON.stringify(byId.get(t.id)));
  if (changed.length) await write(store, view, changed.map((t) => put('transaction', t)));
  return changed.length;
}

/** Deletes many transactions in one append (a transfer goes with all its legs). */
export async function bulkDeleteTransactions(store: FinanceStoreApi, ids: readonly string[]): Promise<number> {
  const wanted = bulkIds(ids);
  const view = await readLedger(store);
  const byId = new Map(view.ledger.transactions.map((t) => [t.id, t]));
  const gone = new Set<string>();
  for (const id of wanted) {
    const tx = byId.get(id);
    if (!tx) throw notFound('transaction', id);
    for (const leg of legsOf(view, tx)) gone.add(leg.id);
  }
  await write(store, view, [...gone].map((id) => del('transaction', id)));
  return gone.size;
}

/** Sets one category (or none) on many transactions in a single append. */
export async function recategorise(store: FinanceStoreApi, ids: readonly string[], categoryId: string | null): Promise<number> {
  if (!Array.isArray(ids) || !ids.length) throw new LedgerInputError('choose at least one transaction');
  if (ids.length > 1000) throw new LedgerInputError('at most 1000 transactions at once');
  const view = await readLedger(store);
  const category = categoryId ? view.ledger.categories.find((c) => c.id === categoryId) : undefined;
  if (categoryId && !category) throw new LedgerInputError('category does not exist');
  const byId = new Map(view.ledger.transactions.map((t) => [t.id, t]));
  const rows: Transaction[] = [];
  for (const id of new Set(ids)) {
    const tx = byId.get(id);
    if (!tx) throw notFound('transaction', id);
    try {
      checkCategoryFits(category, tx.direction, Boolean(tx.transferId));
    } catch (err) {
      throw new LedgerInputError(`${tx.date} ${tx.payee || 'transaction'}: ${(err as Error).message}`);
    }
    if (tx.categoryId !== (categoryId ?? null)) rows.push({ ...tx, categoryId: categoryId ?? null });
  }
  if (rows.length) await write(store, view, rows.map((t) => put('transaction', t)));
  return rows.length;
}
