/**
 * Finance events: the immutable records every device appends, and the merge
 * that turns all devices' events into one state.
 *
 * An entity's state is its latest event ordered by (ts, deviceId, id); a
 * `delete` is a tombstone that hides it until a later `put`. The order the
 * events arrive in never matters.
 */

export const SCHEMA_VERSION = 1;

export const ENTITY_KINDS = [
  'holding',
  'account',
  'category',
  'transaction',
  'rule',
  'importBatch',
  'syncCursor',
  'reviewItem',
  'setting',
] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

export const EVENT_OPS = ['put', 'delete'] as const;
export type EventOp = (typeof EVENT_OPS)[number];

/** The payload of every event names the entity it is about by `id`. */
export interface EventPayload {
  id: string;
  [key: string]: unknown;
}

export interface FinanceEvent {
  id: string;
  /** UTC ISO timestamp. */
  ts: string;
  deviceId: string;
  schemaVersion: number;
  entity: EntityKind;
  op: EventOp;
  payload: EventPayload;
  /**
   * Groups the events of one user action (an edit, a bulk change, an undo),
   * so the action can be undone as a whole. Optional: older events have none.
   */
  actionId?: string;
}

/** What a caller hands to `append`: the store fills in id, ts, deviceId and schemaVersion. */
export interface NewEvent {
  entity: EntityKind;
  op: EventOp;
  payload: EventPayload;
  actionId?: string;
}

export function isEntityKind(value: unknown): value is EntityKind {
  return typeof value === 'string' && (ENTITY_KINDS as readonly string[]).includes(value);
}

export function isEventOp(value: unknown): value is EventOp {
  return typeof value === 'string' && (EVENT_OPS as readonly string[]).includes(value);
}

const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** A reason the value is not a well-formed event, or null when it is one. */
export function eventShapeProblem(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'not an object';
  const e = value as Record<string, unknown>;
  if (typeof e.id !== 'string' || e.id === '') return 'missing id';
  if (typeof e.ts !== 'string' || !ISO_TS.test(e.ts)) return 'ts is not a UTC ISO timestamp';
  if (typeof e.deviceId !== 'string' || e.deviceId === '') return 'missing deviceId';
  if (typeof e.schemaVersion !== 'number' || !Number.isInteger(e.schemaVersion)) return 'schemaVersion is not an integer';
  if (!isEntityKind(e.entity)) return `unknown entity "${String(e.entity)}"`;
  if (!isEventOp(e.op)) return `unknown op "${String(e.op)}"`;
  const p = e.payload as Record<string, unknown> | null;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return 'payload is not an object';
  if (typeof p.id !== 'string' || p.id === '') return 'payload has no id';
  if (e.actionId !== undefined && (typeof e.actionId !== 'string' || e.actionId === '')) return 'actionId is not text';
  return null;
}

/** Total order of events: ts, then deviceId, then event id. */
export function compareEvents(a: FinanceEvent, b: FinanceEvent): number {
  if (a.ts !== b.ts) return a.ts < b.ts ? -1 : 1;
  if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

export interface EntityRecord {
  payload: EventPayload;
  /** The event that set this state. */
  event: FinanceEvent;
}

export type FinanceState = Record<EntityKind, Map<string, EntityRecord>>;

export function emptyState(): FinanceState {
  const state = {} as FinanceState;
  for (const kind of ENTITY_KINDS) state[kind] = new Map();
  return state;
}

/**
 * Fold events into state. Events with the same id count once; events of an
 * unknown schema version are left out (verify reports them).
 */
export function mergeEvents(events: readonly FinanceEvent[]): FinanceState {
  const seen = new Set<string>();
  const usable: FinanceEvent[] = [];
  for (const e of events) {
    if (e.schemaVersion !== SCHEMA_VERSION) continue;
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    usable.push(e);
  }
  usable.sort(compareEvents);
  const state = emptyState();
  for (const e of usable) {
    const map = state[e.entity];
    if (e.op === 'delete') map.delete(e.payload.id);
    else map.set(e.payload.id, { payload: e.payload, event: e });
  }
  return state;
}

/** The live payloads of one entity kind, sorted by id. */
export function entitiesOf<T = EventPayload>(state: FinanceState, kind: EntityKind): T[] {
  return [...state[kind].values()]
    .sort((a, b) => (a.payload.id < b.payload.id ? -1 : a.payload.id > b.payload.id ? 1 : 0))
    .map((r) => r.payload as unknown as T);
}

/** A stable, order-independent rendering of state, for comparisons. */
export function stateSnapshot(state: FinanceState): Record<string, Record<string, EventPayload>> {
  const out: Record<string, Record<string, EventPayload>> = {};
  for (const kind of ENTITY_KINDS) {
    const entries = [...state[kind].entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    out[kind] = Object.fromEntries(entries.map(([id, r]) => [id, r.payload]));
  }
  return out;
}
