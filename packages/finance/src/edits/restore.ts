/**
 * Restoring a deleted record from "Recently deleted": its last live state is
 * written back as a new `put`. A transfer comes back with both legs. A
 * transaction whose account is gone waits until the account is restored; a
 * category that is gone is cleared rather than guessed. An alert transaction
 * that comes back takes its review row out of the queue again, so it can
 * never be booked twice.
 */

import { LedgerInputError, type Category, type Transaction } from '../ledger/model.js';
import { entitiesOf, type EntityKind, type EventPayload, type NewEvent } from '../store/events.js';
import type { FinanceStoreApi, ReadResult } from '../store/store.js';
import { deletedOf, lastLiveState } from './actions.js';

export const RESTORABLE = ['transaction', 'account', 'category', 'rule', 'holding'] as const;
export type RestorableKind = (typeof RESTORABLE)[number];

export function isRestorable(value: unknown): value is RestorableKind {
  return typeof value === 'string' && (RESTORABLE as readonly string[]).includes(value);
}

function put(entity: EntityKind, payload: object): NewEvent {
  return { entity, op: 'put', payload: payload as EventPayload };
}

/** The review row an alert transaction came from: by its id in transactionIds, else by sourceRef. */
interface ReviewRow {
  id: string;
  sourceRef: string;
  status: string;
  transactionIds: string[];
  decidedAt: string | null;
}

function baseRef(ref: string): string {
  const hash = ref.indexOf('#');
  return hash < 0 ? ref : ref.slice(0, hash);
}

function transactionEvents(read: ReadResult, tx: Transaction, now: () => Date): NewEvent[] {
  const legs: Transaction[] = [tx];
  if (tx.transferId) {
    for (const d of deletedOf<Transaction>(read, 'transaction', Number.MAX_SAFE_INTEGER)) {
      if (d.id !== tx.id && d.payload.transferId === tx.transferId) legs.push(d.payload);
    }
  }
  const categories = new Set(entitiesOf<Category>(read.state, 'category').map((c) => c.id));
  const categoriesSaved = read.events.some((e) => e.entity === 'category');
  const events: NewEvent[] = [];
  for (const leg of legs) {
    if (!read.state.account.has(leg.accountId)) throw new LedgerInputError('its account was deleted; restore the account first', 409);
    const categoryId = leg.categoryId && (!categoriesSaved || categories.has(leg.categoryId)) ? leg.categoryId : null;
    events.push(put('transaction', { ...leg, categoryId }));
  }
  // Keep the review queue consistent: a pending row for a restored alert transaction is accepted again.
  const ids = new Set(legs.map((l) => l.id));
  const refs = new Set(legs.filter((l) => l.source === 'alert' && l.sourceRef).map((l) => baseRef(l.sourceRef!)));
  for (const item of entitiesOf<ReviewRow>(read.state, 'reviewItem')) {
    if (item.status !== 'pending') continue;
    if (!refs.has(item.sourceRef) && !item.transactionIds.some((t) => ids.has(t))) continue;
    events.push(put('reviewItem', { ...item, status: 'accepted', decidedAt: now().toISOString(), transactionIds: [...ids] }));
  }
  return events;
}

/** Restores one deleted record (a transfer with both legs). Returns how many records came back. */
export async function restoreRecord(store: FinanceStoreApi, entity: RestorableKind, id: string, now: () => Date = () => new Date()): Promise<number> {
  if (!isRestorable(entity)) throw new LedgerInputError('that kind of record cannot be restored');
  const read = await store.readAll();
  if (read.state[entity].has(id)) throw new LedgerInputError(`that ${entity} is not deleted`, 409);
  const last = lastLiveState(read, entity, id);
  if (!last) throw new LedgerInputError(`no deleted ${entity} with id ${id}`, 404);
  let events: NewEvent[];
  if (entity === 'transaction') {
    events = transactionEvents(read, last as unknown as Transaction, now);
  } else if (entity === 'category') {
    const c = last as unknown as Category;
    events = [put('category', { ...c, parentId: c.parentId && read.state.category.has(c.parentId) ? c.parentId : null })];
  } else {
    events = [put(entity, last)];
  }
  await store.append(events);
  return events.filter((e) => e.entity === entity).length;
}
