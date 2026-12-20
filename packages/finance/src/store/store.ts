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
 *
 * Local-first mode (`localFirst`, used by the dashboard) changes when the
 * backend is called, not what is stored:
 * - `readAll` answers from the local cache and the outbox only; it never waits
 *   for the backend.
 * - `append` writes to the outbox and returns at once. A flush a few seconds
 *   later (`flushDelayMs`) packs everything waiting into one segment (split
 *   only when large) and uploads it, so a burst of writes is one file.
 * - `refresh` brings the cache up to date in the background: it uploads the
 *   outbox, then lists what is new (the backend's cheap `listRecent` for the
 *   current and previous month; a full walk on request, on first use and at
 *   most once every `fullRefreshEveryMs`) and fetches only segments it has
 *   not cached. One refresh runs at a time; callers during it share it.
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
  /** Reads from the local cache, writes through the outbox, backend refreshed in the background (see above). */
  localFirst?: boolean | LocalFirstOptions;
}

export interface LocalFirstOptions {
  /** How long after a write the outbox is flushed; writes in between share one segment. Default 3 s. */
  flushDelayMs?: number;
  /** A routine refresh becomes a full walk when the last full walk is older than this. Default 24 h. */
  fullRefreshEveryMs?: number;
}

export const DEFAULT_FLUSH_DELAY_MS = 3_000;
export const DEFAULT_FULL_REFRESH_EVERY_MS = 24 * 60 * 60_000;
export const DEFAULT_AUTO_REFRESH_EVERY_MS = 5 * 60_000;

export interface RefreshReport {
  /** False when the backend could not be reached or a segment could not be fetched. */
  ok: boolean;
  /** True when this refresh walked the whole tree. */
  full: boolean;
  /** Segments fetched that were not cached before. */
  newSegments: number;
  /** Outbox segments uploaded. */
  uploaded: number;
  /** Outbox segments still waiting. */
  waiting: number;
  ms: number;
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
  /** True for a local-first store (reads never wait for the backend). */
  localFirst: boolean;
  /** A background refresh is running. */
  refreshing: boolean;
  /** When the last refresh that reached the backend finished (kept across restarts). */
  lastRefreshAt: string | null;
  lastFullRefreshAt: string | null;
  /** Goes up whenever the local data changes (a write, or a refresh that found new segments). */
  dataVersion: number;
  /** Goes up only when a refresh brought segments this process had not seen (another device's writes). */
  remoteVersion: number;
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
  /** Local-first refresh bookkeeping: times and the backend's remembered folders. */
  listing?: { lastRefreshAt?: string | null; lastFullAt?: string | null; backend?: unknown };
}

interface CachedText {
  label: string;
  deviceId: string;
  text: string;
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

/** The current UTC month and the one before it, YYYY-MM, newest first (segment folders are named by UTC month). */
export function recentMonths(nowMs: number): [string, string] {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const fmt = (t: Date) => `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}`;
  return [fmt(new Date(Date.UTC(y, m, 1))), fmt(new Date(Date.UTC(y, m - 1, 1)))];
}

function timeOf(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string') return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : t;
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
  private lastFlushFailed = false;
  // Local-first mode
  private readonly localFirst: Required<LocalFirstOptions> | null;
  private memory: Map<string, CachedText> | null = null;
  private refreshing: Promise<RefreshReport> | null = null;
  private fullRequested = false;
  private listingImported = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private autoTimer: ReturnType<typeof setInterval> | null = null;
  private lastRefreshAt: string | null = null;
  private lastFullAt: string | null = null;
  private dataVersion = 0;
  private remoteVersion = 0;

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
    const lf = options.localFirst;
    this.localFirst = lf
      ? {
          flushDelayMs: (typeof lf === 'object' ? lf.flushDelayMs : undefined) ?? DEFAULT_FLUSH_DELAY_MS,
          fullRefreshEveryMs: (typeof lf === 'object' ? lf.fullRefreshEveryMs : undefined) ?? DEFAULT_FULL_REFRESH_EVERY_MS,
        }
      : null;
  }

  isLocalFirst(): boolean {
    return this.localFirst !== null;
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
    // Local-first reads see a segment the moment it is cached, before the index is saved.
    this.memory?.set(ref.key, { label: refLabel(ref), deviceId: ref.deviceId, text });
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
    this.memory = null;
    this.listingImported = false;
    this.lastRefreshAt = null;
    this.lastFullAt = null;
    this.dataVersion += 1;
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

  /**
   * Packs every waiting outbox file into as few segments as the size limit
   * allows (local-first mode), so a burst of writes uploads as one file. Event
   * ids seen twice (left by an interrupted packing) are kept once. Synchronous,
   * so no write lands half-way through.
   */
  private packOutbox(): void {
    const names = this.outboxNames();
    if (names.length < 2) return;
    const seen = new Set<string>();
    const lines: string[] = [];
    for (const name of names) {
      for (const raw of readFileSync(join(this.outboxDir, name), 'utf8').split('\n')) {
        const line = raw.trim();
        if (line === '') continue;
        let id: unknown;
        try {
          id = (JSON.parse(line) as { id?: unknown }).id;
        } catch {
          id = undefined; // an unreadable line is kept, so reading it still warns
        }
        if (typeof id === 'string') {
          if (seen.has(id)) continue;
          seen.add(id);
        }
        lines.push(`${line}\n`);
      }
    }
    const chunks: string[] = [];
    let current = '';
    for (const line of lines) {
      if (current && Buffer.byteLength(current + line, 'utf8') > this.maxSegmentBytes) {
        chunks.push(current);
        current = '';
      }
      current += line;
    }
    if (current) chunks.push(current);
    // New names: a name that may already have been uploaded is never reused for different content.
    for (const chunk of chunks) {
      this.seq += 1;
      this.toOutbox(segmentName(this.nextTs(), this.seq), chunk);
    }
    for (const name of names) unlinkSync(join(this.outboxDir, name));
  }

  /** Uploads the outbox in name order; stops at the first failure. */
  async flushOutbox(): Promise<{ uploaded: number; remaining: number }> {
    if (this.offlineOnly) return { uploaded: 0, remaining: this.outboxSize() };
    while (this.flushing) await this.flushing;
    let uploaded = 0;
    this.lastFlushFailed = false;
    const run = (async () => {
      if (this.localFirst) this.packOutbox();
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
        this.lastFlushFailed = true;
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

    if (this.localFirst) {
      const written = chunks.map((chunk, i) => this.toOutbox(names[i], chunk));
      this.dataVersion += 1;
      this.scheduleFlush();
      return { events, segments: written, queued: true };
    }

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
    if (this.localFirst) this.ensureMemory();
    return {
      backend: this.backend.kind,
      deviceId: this.id,
      outbox: this.outboxSize(),
      offline: offline || this.lastError !== null,
      lastError: this.lastError,
      lastSyncAt: this.lastSyncAt,
      localFirst: this.localFirst !== null,
      refreshing: this.refreshing !== null,
      lastRefreshAt: this.lastRefreshAt,
      lastFullRefreshAt: this.lastFullAt,
      dataVersion: this.dataVersion,
      remoteVersion: this.remoteVersion,
    };
  }

  // -------------------------------------------------------------------------
  // Local-first mode
  // -------------------------------------------------------------------------

  /** Loads the cached segments into memory once; later fetches and uploads add to it. */
  private ensureMemory(): Map<string, CachedText> {
    if (this.memory) return this.memory;
    const index = this.loadIndex();
    const memory = new Map<string, CachedText>();
    for (const [key, entry] of Object.entries(index.entries).sort(([, a], [, b]) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      let text: string;
      try {
        text = readFileSync(join(this.segmentsDir, entry.file), 'utf8');
      } catch {
        continue;
      }
      memory.set(key, { label: `events/${entry.deviceId}/${entry.month}/${entry.name}`, deviceId: entry.deviceId, text });
    }
    if (this.lastRefreshAt === null) this.lastRefreshAt = index.listing?.lastRefreshAt ?? null;
    if (this.lastFullAt === null) this.lastFullAt = index.listing?.lastFullAt ?? null;
    this.memory = memory;
    return memory;
  }

  /** The merged state from the cache and the outbox; never calls the backend. */
  private readLocal(): ReadResult {
    const sources: Source[] = [];
    const warnings: SegmentWarning[] = [];
    for (const cached of this.ensureMemory().values()) {
      const parsed = parseSegment(cached.text, cached.label);
      warnings.push(...parsed.warnings);
      sources.push({ label: cached.label, deviceId: cached.deviceId, events: parsed.events });
    }
    for (const name of this.outboxNames()) {
      let text: string;
      try {
        text = readFileSync(join(this.outboxDir, name), 'utf8');
      } catch {
        continue; // uploaded and moved into the cache since it was listed
      }
      const parsed = parseSegment(text, `outbox/${name}`);
      warnings.push(...parsed.warnings);
      sources.push({ label: `outbox/${name}`, deviceId: this.id, events: parsed.events });
    }
    const events = sources.flatMap((s) => s.events);
    return { state: mergeEvents(events), events, warnings, sync: this.syncStatus() };
  }

  private scheduleFlush(): void {
    if (!this.localFirst || this.offlineOnly || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.refresh();
    }, this.localFirst.flushDelayMs);
    this.flushTimer.unref?.();
  }

  /**
   * Brings the local cache up to date with the backend: uploads the outbox,
   * lists what is new and fetches it. One runs at a time; a call while one
   * runs shares it (a full refresh asked for meanwhile runs after it). Never
   * throws: a failure is in the report and in the sync status.
   */
  refresh(options: { full?: boolean } = {}): Promise<RefreshReport> {
    if (this.refreshing) {
      if (!options.full) return this.refreshing;
      this.fullRequested = true;
      return this.refreshing.then(() => this.refresh({ full: true }));
    }
    if (options.full) this.fullRequested = true;
    const run = this.runRefresh().finally(() => {
      this.refreshing = null;
    });
    this.refreshing = run;
    return run;
  }

  private async runRefresh(): Promise<RefreshReport> {
    const started = this.now();
    const report: RefreshReport = { ok: false, full: false, newSegments: 0, uploaded: 0, waiting: 0, ms: 0 };
    const finish = () => {
      report.waiting = this.outboxSize();
      report.ms = this.now() - started;
      return report;
    };
    if (this.offlineOnly) return finish();
    try {
      this.ensureMemory();
      const flush = await this.flushOutbox();
      report.uploaded = flush.uploaded;

      const index = this.loadIndex();
      if (!this.listingImported) {
        this.backend.importListing?.(index.listing?.backend);
        this.listingImported = true;
      }
      const lastFull = timeOf(this.lastFullAt);
      const full =
        this.fullRequested ||
        !this.backend.listRecent ||
        lastFull === null ||
        started - lastFull >= (this.localFirst?.fullRefreshEveryMs ?? DEFAULT_FULL_REFRESH_EVERY_MS);
      if (full) this.fullRequested = false;
      report.full = full;

      let refs: SegmentRef[];
      try {
        refs = full ? await this.backend.listSegments() : await this.backend.listRecent!(recentMonths(started));
      } catch (err) {
        this.noteFailure('could not refresh from the store; showing saved data', err);
        return finish();
      }
      let fetchFailed = false;
      const memory = this.ensureMemory();
      for (const ref of refs) {
        if (memory.has(ref.key)) continue;
        // Cached on disk by another process on this device (the terminal sync): no need to fetch it again.
        const onDisk = this.readCached(index, ref.key);
        if (onDisk !== null) {
          memory.set(ref.key, { label: refLabel(ref), deviceId: ref.deviceId, text: onDisk });
          report.newSegments += 1;
          continue;
        }
        let text: string;
        try {
          text = await this.backend.readSegment(ref);
        } catch (err) {
          fetchFailed = true;
          this.noteFailure(`could not fetch ${refLabel(ref)}`, err);
          continue;
        }
        const parsed = parseSegment(text, refLabel(ref));
        for (const w of parsed.warnings) this.logger.warn(`Investment Buddy store: skipped ${w.file} line ${w.line}: ${w.message}`);
        this.cacheSegment(index, ref, text);
        report.newSegments += 1;
      }
      if (full) this.lastFullAt = new Date(this.now()).toISOString();
      this.lastRefreshAt = new Date(this.now()).toISOString();
      index.listing = {
        lastRefreshAt: this.lastRefreshAt,
        lastFullAt: this.lastFullAt,
        backend: this.backend.exportListing?.(),
      };
      this.saveIndex(index);
      if (report.newSegments) {
        this.dataVersion += 1;
        this.remoteVersion += 1;
      }
      if (!fetchFailed && !this.lastFlushFailed) this.noteSuccess();
      report.ok = !fetchFailed && !this.lastFlushFailed;
      try {
        this.writeAtomic(join(this.cacheDir, 'state.json'), `${JSON.stringify(stateSnapshot(this.readLocal().state))}\n`);
      } catch (err) {
        this.logger.warn(`Investment Buddy store: could not write the state cache: ${errorText(err)}`);
      }
    } catch (err) {
      this.noteFailure('refresh stopped', err);
    }
    finish();
    // Writes that arrived during this refresh go up shortly, unless the backend just failed.
    if (report.ok && report.waiting) this.scheduleFlush();
    return report;
  }

  /** Refreshes now and then every `everyMs` (local-first mode). Timers do not keep the process alive. */
  startAutoRefresh(everyMs: number = DEFAULT_AUTO_REFRESH_EVERY_MS): void {
    if (!this.localFirst || this.autoTimer) return;
    void this.refresh();
    this.autoTimer = setInterval(() => void this.refresh(), everyMs);
    this.autoTimer.unref?.();
  }

  /** Stops the background timers. The outbox stays on disk for the next start. */
  close(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.autoTimer) clearInterval(this.autoTimer);
    this.flushTimer = null;
    this.autoTimer = null;
  }

  async readAll(): Promise<ReadResult> {
    if (this.localFirst) return this.readLocal();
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
