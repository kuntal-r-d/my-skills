/**
 * Actions over the finance store: every add, edit, delete, bulk change and
 * restore the pages make is appended under one `actionId`, so it can be
 * undone as a whole, and every record's history and every deleted record
 * can be read back from the events. Nothing is ever lost: a delete is a
 * tombstone event, an undo is a set of reversing events, a restore is a
 * `put` of the last live state.
 */

import { randomBytes } from 'node:crypto';
import { LedgerInputError, DEFAULT_CATEGORIES } from '../ledger/model.js';
import { compareEvents, type EntityKind, type EventPayload, type FinanceEvent, type NewEvent } from '../store/events.js';
import type { FinanceStoreApi, ReadResult } from '../store/store.js';

/** The prefix of the actionId an undo writes its reversing events under. */
export const UNDO_PREFIX = 'undo-';

export function newActionId(): string {
  return `act-${randomBytes(8).toString('hex')}`;
}

/**
 * A view of `store` whose appends all carry `actionId`. Reads go straight
 * through. Hand it to any function that takes a store.
 */
export function withAction(store: FinanceStoreApi, actionId: string): FinanceStoreApi {
  return {
    append: (events: readonly NewEvent[]) => store.append(events.map((e) => ({ ...e, actionId }))),
    readAll: () => store.readAll(),
    deviceId: () => store.deviceId(),
    verify: () => store.verify(),
  };
}

/** Runs `fn` against a store that stamps a fresh actionId on every event; returns the id with the result. */
export async function asAction<T>(store: FinanceStoreApi, fn: (s: FinanceStoreApi) => Promise<T>): Promise<{ result: T; actionId: string }> {
  const actionId = newActionId();
  const result = await fn(withAction(store, actionId));
  return { result, actionId };
}

function keyOf(entity: EntityKind, id: string): string {
  return `${entity}\u0000${id}`;
}

/** Every usable event of the store, once each, in merge order, grouped by record. */
function eventsByRecord(read: ReadResult): Map<string, FinanceEvent[]> {
  const seen = new Set<string>();
  const map = new Map<string, FinanceEvent[]>();
  const ordered = [...read.events].sort(compareEvents);
  for (const e of ordered) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    const key = keyOf(e.entity, e.payload.id);
    const list = map.get(key) ?? [];
    list.push(e);
    map.set(key, list);
  }
  return map;
}

const DEFAULT_CATEGORY_IDS = new Set(DEFAULT_CATEGORIES.map((c) => c.id));

export interface UndoResult {
  actionId: string;
  /** The actionId the reversing events were written under. */
  undoActionId: string;
  reverted: number;
}

/**
 * Undoes one action: each record it touched goes back to the state it had
 * just before the action (a record the action created is deleted again).
 * Writes one reversing event per record. Refused when a record was changed
 * again after the action, or the action was already undone.
 *
 * The default categories that a first ledger write saves along with the
 * action are left in place: undoing them would empty the category list.
 */
export async function undoAction(store: FinanceStoreApi, actionId: string): Promise<UndoResult> {
  if (typeof actionId !== 'string' || !actionId) throw new LedgerInputError('actionId is required');
  const read = await store.readAll();
  const undoActionId = `${UNDO_PREFIX}${actionId}`;
  if (read.events.some((e) => e.actionId === undoActionId)) throw new LedgerInputError('that change was already undone', 409);
  const byRecord = eventsByRecord(read);
  const reversing: NewEvent[] = [];
  let found = false;
  for (const [, list] of byRecord) {
    const firstIndex = list.findIndex((e) => e.actionId === actionId);
    if (firstIndex < 0) continue;
    found = true;
    const first = list[firstIndex];
    const last = list[list.length - 1];
    if (last.actionId !== actionId) {
      throw new LedgerInputError(`a ${first.entity} changed again after that change, so it was not undone; edit it directly`, 409);
    }
    const prior = firstIndex > 0 ? list[firstIndex - 1] : null;
    const before = prior && prior.op === 'put' ? prior.payload : null;
    if (first.entity === 'category' && before === null && DEFAULT_CATEGORY_IDS.has(first.payload.id)) continue;
    reversing.push(before ? { entity: first.entity, op: 'put', payload: before } : { entity: first.entity, op: 'delete', payload: { id: first.payload.id } });
  }
  if (!found) throw new LedgerInputError('nothing to undo for that change', 404);
  if (reversing.length) await withAction(store, undoActionId).append(reversing);
  return { actionId, undoActionId, reverted: reversing.length };
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

export interface FieldChange {
  field: string;
  from: unknown;
  to: unknown;
}

export interface HistoryEntry {
  ts: string;
  deviceId: string;
  op: 'add' | 'edit' | 'delete' | 'restore';
  actionId: string | null;
  /** True when this entry was written by an undo. */
  undo: boolean;
  changes: FieldChange[];
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function diff(before: EventPayload | null, after: EventPayload): FieldChange[] {
  const fields = new Set([...Object.keys(before ?? {}), ...Object.keys(after)]);
  fields.delete('id');
  const out: FieldChange[] = [];
  for (const field of [...fields].sort()) {
    const from = before ? (before as Record<string, unknown>)[field] : undefined;
    const to = (after as Record<string, unknown>)[field];
    if (!same(from, to)) out.push({ field, from: from ?? null, to: to ?? null });
  }
  return out;
}

/** A record's history, oldest first: when, which device, and which fields changed from what to what. */
export function historyOf(read: ReadResult, entity: EntityKind, id: string): HistoryEntry[] {
  const list = eventsByRecord(read).get(keyOf(entity, id)) ?? [];
  const out: HistoryEntry[] = [];
  let state: EventPayload | null = null;
  let existed = false;
  for (const e of list) {
    const base = { ts: e.ts, deviceId: e.deviceId, actionId: e.actionId ?? null, undo: (e.actionId ?? '').startsWith(UNDO_PREFIX) };
    if (e.op === 'delete') {
      if (state) out.push({ ...base, op: 'delete', changes: [] });
      state = null;
      continue;
    }
    const op: HistoryEntry['op'] = state ? 'edit' : existed ? 'restore' : 'add';
    const changes = diff(state, e.payload);
    if (op !== 'edit' || changes.length) out.push({ ...base, op, changes: op === 'add' ? [] : changes });
    state = e.payload;
    existed = true;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Recently deleted, and restoring
// ---------------------------------------------------------------------------

export interface DeletedRecord<T = EventPayload> {
  id: string;
  /** The record as it was just before it was deleted. */
  payload: T;
  deletedAt: string;
  deviceId: string;
  actionId: string | null;
}

/** Records of one kind whose latest event is a delete, newest deletion first. */
export function deletedOf<T = EventPayload>(read: ReadResult, entity: EntityKind, limit = 200): DeletedRecord<T>[] {
  const out: DeletedRecord<T>[] = [];
  for (const [key, list] of eventsByRecord(read)) {
    if (!key.startsWith(`${entity}\u0000`)) continue;
    const last = list[list.length - 1];
    if (last.op !== 'delete') continue;
    const lastPut = [...list].reverse().find((e) => e.op === 'put');
    if (!lastPut) continue;
    out.push({ id: last.payload.id, payload: lastPut.payload as unknown as T, deletedAt: last.ts, deviceId: last.deviceId, actionId: last.actionId ?? null });
  }
  return out.sort((a, b) => (a.deletedAt < b.deletedAt ? 1 : a.deletedAt > b.deletedAt ? -1 : a.id < b.id ? -1 : 1)).slice(0, limit);
}

/** The last live state of a deleted record, or null when it is live or never existed. */
export function lastLiveState(read: ReadResult, entity: EntityKind, id: string): EventPayload | null {
  if (read.state[entity].has(id)) return null;
  const list = eventsByRecord(read).get(keyOf(entity, id)) ?? [];
  const lastPut = [...list].reverse().find((e) => e.op === 'put');
  return lastPut ? lastPut.payload : null;
}
