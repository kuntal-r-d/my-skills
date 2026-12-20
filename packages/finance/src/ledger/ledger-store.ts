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
  // Alert numbers mapped to this account on the review screen stay with it.
  const account = { ...buildAccount(input, id), ...(current.alertKeys?.length ? { alertKeys: current.alertKeys } : {}) };
  await write(store, view, [put('account', account)]);
  return account;
}

export async function deleteAccount(store: FinanceStoreApi, id: string): Promise<void> {
  const view = await readLedger(store);
  if (!view.ledger.accounts.some((a) => a.id === id)) throw notFound('account', id);
  const used = view.ledger.transactions.filter((t) => t.accountId === id).length;
  if (used) throw new LedgerInputError(`${used} transactions use this account; move or delete them first`, 409);
  await write(store, view, [del('account', id)]);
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
