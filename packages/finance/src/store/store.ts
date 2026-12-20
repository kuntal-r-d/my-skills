/**
 * FinanceStore: append-only finance events over a segment backend, with a
 * local cache and an outbox.
 *
 * - `append` writes one new segment per call (split when large) under this
 *   device's own directory. When the backend cannot be reached, is rate
 *   limited or holds the write, the segment goes to the local outbox and is
 *   uploaded, in order, by the next successful call. Nothing is lost and
 *   nothing blocks entry.
 * - `readAll` lists every device's segments, fetches only those not already
 *   in the cache, and merges them with the outbox into one state.
 * - The cache (`segments/`, `index.json`, `state.json`) is rebuilt from the
 *   backend and safe to delete while the outbox is empty.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SegmentExistsError, type SegmentBackend, type SegmentRef } from './backend.js';
import {
  SCHEMA_VERSION,
  isEntityKind,
  isEventOp,
  mergeEvents,
  stateSnapshot,
  type FinanceEvent,
  type FinanceState,
  type NewEvent,
} from './events.js';
import {
  DEFAULT_MAX_SEGMENT_BYTES,
  encodeSegments,
  isSegmentName,
  parseSegment,
  segmentName,
  type SegmentWarning,
} from './segments.js';

export const DEFAULT_MAX_FUTURE_SKEW_MS = 5 * 60_000;

export interface StoreLogger {
  warn(message: string): void;
}

export interface FinanceStoreOptions {
  backend: SegmentBackend;
  deviceId: string;
  /** The local cache folder (`.finance-cache/`). */
  cacheDir: string;
  now?: () => number;
  logger?: StoreLogger;
  maxSegmentBytes?: number;
  maxFutureSkewMs?: number;
  /** Never call the backend: appends go to the outbox (for terminal scripts). */
  offline?: boolean;
  deviceLabel?: string;
}

export interface AppendResult {
  events: FinanceEvent[];
  /** Segment names written for this call. */
  segments: string[];
  /** True when the segments are waiting in the outbox. */
  queued: boolean;
}

export interface SyncStatus {
  backend: SegmentBackend['kind'];
  deviceId: string;
  outbox: number;
  /** True when the last backend call failed. */
  offline: boolean;
  lastError: string | null;
  lastSyncAt: string | null;
}

export interface ReadResult {
  state: FinanceState;
  events: FinanceEvent[];
  warnings: SegmentWarning[];
  sync: SyncStatus;
}

export interface VerifyReport {
  ok: boolean;
  events: number;
  files: number;
  duplicateIds: { id: string; files: string[] }[];
  unknownSchemaVersions: { id: string; schemaVersion: number; file: string }[];
  futureEvents: { id: string; ts: string; file: string }[];
  /** Events whose deviceId is not the device directory they were found in. */
  misplacedEvents: { id: string; deviceId: string; file: string }[];
  warnings: SegmentWarning[];
}

/** The interface the rest of Investment Buddy depends on. */
export interface FinanceStoreApi {
  append(events: readonly NewEvent[]): Promise<AppendResult>;
  readAll(): Promise<ReadResult>;
  deviceId(): string;
  verify(): Promise<VerifyReport>;
}

interface CacheIndex {
  backend: string;
  entries: Record<string, { name: string; deviceId: string; month: string; file: string }>;
}

interface Source {
  /** A label for messages: events/<device>/<month>/<name> or outbox/<name>. */
  label: string;
  deviceId: string | null;
  events: FinanceEvent[];
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function refLabel(ref: SegmentRef): string {
  return `events/${ref.deviceId}/${ref.month}/${ref.name}`;
}

export class FinanceStore implements FinanceStoreApi {
  private readonly backend: SegmentBackend;
  private readonly id: string;
  private readonly cacheDir: string;
  private readonly now: () => number;
  private readonly logger: StoreLogger;
  private readonly maxSegmentBytes: number;
  private readonly maxFutureSkewMs: number;
  private readonly offlineOnly: boolean;
  private readonly deviceLabel: string | undefined;
  private lastTs = 0;
  private seq = 0;
  private registered = false;
  private lastError: string | null = null;
  private lastSyncAt: string | null = null;
  private flushing: Promise<void> | null = null;

  constructor(options: FinanceStoreOptions) {
    this.backend = options.backend;
    this.id = options.deviceId;
    this.cacheDir = options.cacheDir;
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger ?? { warn: (m) => console.warn(m) };
    this.maxSegmentBytes = options.maxSegmentBytes ?? DEFAULT_MAX_SEGMENT_BYTES;
    this.maxFutureSkewMs = options.maxFutureSkewMs ?? DEFAULT_MAX_FUTURE_SKEW_MS;
    this.offlineOnly = options.offline ?? false;
    this.deviceLabel = options.deviceLabel;
  }

  deviceId(): string {
    return this.id;
  }

  // -------------------------------------------------------------------------
  // Local folders
  // -------------------------------------------------------------------------

  private get outboxDir(): string {
    return join(this.cacheDir, 'outbox');
  }

  private get segmentsDir(): string {
    return join(this.cacheDir, 'segments');
  }

  private outboxNames(): string[] {
    if (!existsSync(this.outboxDir)) return [];
    return readdirSync(this.outboxDir).filter(isSegmentName).sort();
  }

  outboxSize(): number {
    return this.outboxNames().length;
  }

  private writeAtomic(path: string, text: string): void {
    const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, path);
  }

  private loadIndex(): CacheIndex {
    const path = join(this.cacheDir, 'index.json');
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as CacheIndex;
      if (parsed.backend === this.backend.kind && parsed.entries && typeof parsed.entries === 'object') return parsed;
    } catch {
      // Missing or unreadable index: start over; the cache is rebuildable.
    }
    return { backend: this.backend.kind, entries: {} };
  }

  private saveIndex(index: CacheIndex): void {
    mkdirSync(this.cacheDir, { recursive: true });
    this.writeAtomic(join(this.cacheDir, 'index.json'), `${JSON.stringify(index)}\n`);
  }

  private cacheSegment(index: CacheIndex, ref: SegmentRef, text: string): void {
    mkdirSync(this.segmentsDir, { recursive: true });
    const file = `${createHash('sha256').update(ref.key).digest('hex').slice(0, 32)}.jsonl`;
    this.writeAtomic(join(this.segmentsDir, file), text);
    index.entries[ref.key] = { name: ref.name, deviceId: ref.deviceId, month: ref.month, file };
  }

  private readCached(index: CacheIndex, key: string): string | null {
    const entry = index.entries[key];
    if (!entry) return null;
    try {
      return readFileSync(join(this.segmentsDir, entry.file), 'utf8');
    } catch {
      delete index.entries[key];
      return null;
    }
  }

  /** Deletes the cache. Refused while changes wait in the outbox, which lives inside it. */
  clearCache(): void {
    const waiting = this.outboxSize();
    if (waiting) throw new Error(`${waiting} changes are waiting to sync; the cache holds them, so it was not deleted`);
    rmSync(this.cacheDir, { recursive: true, force: true });
  }

  // -------------------------------------------------------------------------
  // Backend calls
  // -------------------------------------------------------------------------

  private noteFailure(what: string, err: unknown): void {
    this.lastError = `${what}: ${errorText(err)}`;
    this.logger.warn(`Investment Buddy store: ${this.lastError}`);
  }

  private noteSuccess(): void {
    this.lastError = null;
    this.lastSyncAt = new Date(this.now()).toISOString();
  }

  private async ensureRegistered(): Promise<void> {
    if (this.registered) return;
    await this.backend.registerDevice({
      deviceId: this.id,
      registeredAt: new Date(this.now()).toISOString(),
      ...(this.deviceLabel ? { label: this.deviceLabel } : {}),
    });
    this.registered = true;
  }

  /** Uploads one segment, returning its ref, or throws. */
  private async upload(name: string, text: string): Promise<SegmentRef | null> {
    await this.ensureRegistered();
    try {
      return await this.backend.writeSegment(name, text);
    } catch (err) {
      // Already there: an earlier upload of this same outbox file landed.
      if (err instanceof SegmentExistsError) return null;
      throw err;
    }
  }

  /** Uploads the outbox in name order; stops at the first failure. */
  async flushOutbox(): Promise<{ uploaded: number; remaining: number }> {
    if (this.offlineOnly) return { uploaded: 0, remaining: this.outboxSize() };
    while (this.flushing) await this.flushing;
    let uploaded = 0;
    const run = (async () => {
      const index = this.loadIndex();
      try {
        for (const name of this.outboxNames()) {
          const path = join(this.outboxDir, name);
          const text = readFileSync(path, 'utf8');
          const ref = await this.upload(name, text);
          if (ref) this.cacheSegment(index, ref, text);
          unlinkSync(path);
          uploaded += 1;
        }
        if (uploaded) this.noteSuccess();
      } catch (err) {
        this.noteFailure('changes kept in the outbox', err);
      } finally {
        if (uploaded) this.saveIndex(index);
      }
    })();
    this.flushing = run;
    try {
      await run;
    } finally {
      this.flushing = null;
    }
    return { uploaded, remaining: this.outboxSize() };
  }

  private toOutbox(name: string, text: string): string {
    mkdirSync(this.outboxDir, { recursive: true });
    let candidate = name;
    for (;;) {
      try {
        writeFileSync(join(this.outboxDir, candidate), text, { flag: 'wx', mode: 0o600 });
        return candidate;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        this.seq += 1;
        candidate = segmentName(new Date(this.lastTs).toISOString(), this.seq);
      }
    }
  }

  // -------------------------------------------------------------------------
  // The FinanceStore interface
  // -------------------------------------------------------------------------

  private nextTs(): string {
    const t = Math.max(this.now(), this.lastTs + 1);
    this.lastTs = t;
    return new Date(t).toISOString();
  }

  async append(newEvents: readonly NewEvent[]): Promise<AppendResult> {
    if (!newEvents.length) return { events: [], segments: [], queued: false };
    for (const e of newEvents) {
      if (!isEntityKind(e.entity)) throw new Error(`unknown entity "${String(e.entity)}"`);
      if (!isEventOp(e.op)) throw new Error(`unknown op "${String(e.op)}"`);
      if (!e.payload || typeof e.payload.id !== 'string' || e.payload.id === '') throw new Error('every event payload needs an id');
    }
    const events: FinanceEvent[] = newEvents.map((e) => ({
      id: randomUUID(),
      ts: this.nextTs(),
      deviceId: this.id,
      schemaVersion: SCHEMA_VERSION,
      entity: e.entity,
      op: e.op,
      payload: structuredClone(e.payload),
      ...(typeof e.actionId === 'string' && e.actionId ? { actionId: e.actionId } : {}),
    }));
    const chunks = encodeSegments(events, this.maxSegmentBytes);
    const names = chunks.map(() => {
      this.seq += 1;
      return segmentName(events[0].ts, this.seq);
    });

    let queued = this.offlineOnly;
    if (!queued && this.outboxSize()) {
      const { remaining } = await this.flushOutbox();
      queued = remaining > 0;
    }
    const written: string[] = [];
    const index = this.loadIndex();
    let uploadedAny = false;
    for (let i = 0; i < chunks.length; i++) {
      if (!queued) {
        try {
          const ref = await this.upload(names[i], chunks[i]);
          if (ref) this.cacheSegment(index, ref, chunks[i]);
          uploadedAny = true;
          written.push(names[i]);
          continue;
        } catch (err) {
          this.noteFailure('saved to the outbox', err);
          queued = true;
        }
      }
      written.push(this.toOutbox(names[i], chunks[i]));
    }
    if (uploadedAny) {
      this.saveIndex(index);
      this.noteSuccess();
    }
    return { events, segments: written, queued };
  }

  private async load(): Promise<{ sources: Source[]; warnings: SegmentWarning[]; offline: boolean }> {
    const index = this.loadIndex();
    const sources: Source[] = [];
    const warnings: SegmentWarning[] = [];
    let offline = this.offlineOnly;
    let refs: SegmentRef[] | null = null;

    if (!offline) {
      if (this.outboxSize()) await this.flushOutbox();
      try {
        refs = await this.backend.listSegments();
      } catch (err) {
        this.noteFailure('could not list segments; showing cached data', err);
        offline = true;
      }
    }

    let indexChanged = false;
    if (refs) {
      let fetchFailed = false;
      for (const ref of refs) {
        let text = this.readCached(index, ref.key);
        if (text === null) {
          try {
            text = await this.backend.readSegment(ref);
            this.cacheSegment(index, ref, text);
            indexChanged = true;
          } catch (err) {
            fetchFailed = true;
            this.noteFailure(`could not fetch ${refLabel(ref)}`, err);
            continue;
          }
        }
        const parsed = parseSegment(text, refLabel(ref));
        warnings.push(...parsed.warnings);
        sources.push({ label: refLabel(ref), deviceId: ref.deviceId, events: parsed.events });
      }
      if (!fetchFailed) this.noteSuccess();
    } else {
      for (const [, entry] of Object.entries(index.entries).sort(([, a], [, b]) => (a.name < b.name ? -1 : 1))) {
        let text: string;
        try {
          text = readFileSync(join(this.segmentsDir, entry.file), 'utf8');
        } catch {
          continue;
        }
        const label = `events/${entry.deviceId}/${entry.month}/${entry.name}`;
        const parsed = parseSegment(text, label);
        warnings.push(...parsed.warnings);
        sources.push({ label, deviceId: entry.deviceId, events: parsed.events });
      }
    }
    if (indexChanged) this.saveIndex(index);

    for (const name of this.outboxNames()) {
      const label = `outbox/${name}`;
      const parsed = parseSegment(readFileSync(join(this.outboxDir, name), 'utf8'), label);
      warnings.push(...parsed.warnings);
      sources.push({ label, deviceId: this.id, events: parsed.events });
    }
    for (const w of warnings) this.logger.warn(`Investment Buddy store: skipped ${w.file} line ${w.line}: ${w.message}`);
    return { sources, warnings, offline };
  }

  syncStatus(offline = false): SyncStatus {
    return {
      backend: this.backend.kind,
      deviceId: this.id,
      outbox: this.outboxSize(),
      offline: offline || this.lastError !== null,
      lastError: this.lastError,
      lastSyncAt: this.lastSyncAt,
    };
  }

  async readAll(): Promise<ReadResult> {
    const { sources, warnings, offline } = await this.load();
    const events = sources.flatMap((s) => s.events);
    const state = mergeEvents(events);
    try {
      mkdirSync(this.cacheDir, { recursive: true });
      this.writeAtomic(join(this.cacheDir, 'state.json'), `${JSON.stringify(stateSnapshot(state))}\n`);
    } catch (err) {
      this.logger.warn(`Investment Buddy store: could not write the state cache: ${errorText(err)}`);
    }
    return { state, events, warnings, sync: this.syncStatus(offline) };
  }

  async verify(): Promise<VerifyReport> {
    const { sources, warnings } = await this.load();
    const filesById = new Map<string, string[]>();
    const unknownSchemaVersions: VerifyReport['unknownSchemaVersions'] = [];
    const futureEvents: VerifyReport['futureEvents'] = [];
    const misplacedEvents: VerifyReport['misplacedEvents'] = [];
    const limit = this.now() + this.maxFutureSkewMs;
    let count = 0;
    for (const source of sources) {
      for (const e of source.events) {
        count += 1;
        const files = filesById.get(e.id) ?? [];
        files.push(source.label);
        filesById.set(e.id, files);
        if (e.schemaVersion !== SCHEMA_VERSION) {
          unknownSchemaVersions.push({ id: e.id, schemaVersion: e.schemaVersion, file: source.label });
        }
        if (Date.parse(e.ts) > limit) futureEvents.push({ id: e.id, ts: e.ts, file: source.label });
        if (source.deviceId !== null && e.deviceId !== source.deviceId) {
          misplacedEvents.push({ id: e.id, deviceId: e.deviceId, file: source.label });
        }
      }
    }
    const duplicateIds = [...filesById.entries()]
      .filter(([, files]) => files.length > 1)
      .map(([id, files]) => ({ id, files }))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    return {
      ok: !duplicateIds.length && !unknownSchemaVersions.length && !futureEvents.length && !misplacedEvents.length && !warnings.length,
      events: count,
      files: sources.length,
      duplicateIds,
      unknownSchemaVersions,
      futureEvents,
      misplacedEvents,
      warnings,
    };
  }
}
