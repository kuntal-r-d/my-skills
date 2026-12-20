/**
 * Where segment files live. Two backends share this interface: a plain
 * folder (tests and the offline fallback) and Google Drive through
 * connector-mcp (drive-backend.ts).
 *
 * A backend is opened for one device and can only write under that device's
 * own directory: `writeSegment` takes no device id, so no caller can name
 * another device's directory.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeviceId, isMonth, isSegmentName, monthOfSegment } from './segments.js';

export interface SegmentRef {
  /** Unique within the backend: a relative path for a folder, a Drive file id for Drive. */
  key: string;
  deviceId: string;
  month: string;
  name: string;
}

export interface DeviceRecord {
  deviceId: string;
  registeredAt: string;
  label?: string;
}

export interface SegmentBackend {
  readonly kind: 'folder' | 'connector';
  /** Writes devices/<deviceId>.json once; does nothing when it is already there. */
  registerDevice(record: DeviceRecord): Promise<void>;
  /** Every device's segments (the full walk). */
  listSegments(): Promise<SegmentRef[]>;
  /**
   * Optional cheap listing for a routine refresh: segments of these months
   * (YYYY-MM) only, which may leave out older ones. A backend without it is
   * always walked in full.
   */
  listRecent?(months: readonly string[]): Promise<SegmentRef[]>;
  /** Optional: what the backend learnt about its folders, for the store to keep in its cache index. */
  exportListing?(): unknown;
  /** Optional: the state `exportListing` returned in an earlier run. Unusable state is ignored. */
  importListing?(state: unknown): void;
  readSegment(ref: SegmentRef): Promise<string>;
  /** Writes a new segment under this device's own directory; never overwrites. */
  writeSegment(name: string, text: string): Promise<SegmentRef>;
}

/** Thrown when a segment of that name already exists for this device. */
export class SegmentExistsError extends Error {
  constructor(name: string) {
    super(`segment ${name} already exists`);
    this.name = 'SegmentExistsError';
  }
}

function dirs(path: string): string[] {
  if (!existsSync(path)) return [];
  return readdirSync(path).filter((n) => statSync(join(path, n)).isDirectory());
}

export class FolderBackend implements SegmentBackend {
  readonly kind = 'folder' as const;

  constructor(
    private readonly root: string,
    private readonly ownDeviceId: string,
  ) {
    if (!isDeviceId(ownDeviceId)) throw new Error(`not a device id: "${ownDeviceId}"`);
  }

  async registerDevice(record: DeviceRecord): Promise<void> {
    if (record.deviceId !== this.ownDeviceId) throw new Error('a device registers only itself');
    const dir = join(this.root, 'devices');
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(join(dir, `${record.deviceId}.json`), `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }

  async listSegments(): Promise<SegmentRef[]> {
    const base = join(this.root, 'events');
    const refs: SegmentRef[] = [];
    for (const deviceId of dirs(base).filter(isDeviceId)) {
      for (const month of dirs(join(base, deviceId)).filter(isMonth)) {
        for (const name of readdirSync(join(base, deviceId, month)).filter(isSegmentName)) {
          refs.push({ key: `events/${deviceId}/${month}/${name}`, deviceId, month, name });
        }
      }
    }
    return refs;
  }

  async readSegment(ref: SegmentRef): Promise<string> {
    return readFileSync(join(this.root, 'events', ref.deviceId, ref.month, ref.name), 'utf8');
  }

  async writeSegment(name: string, text: string): Promise<SegmentRef> {
    if (!isSegmentName(name)) throw new Error(`not a segment name: "${name}"`);
    const month = monthOfSegment(name);
    const dir = join(this.root, 'events', this.ownDeviceId, month);
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(join(dir, name), text, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new SegmentExistsError(name);
      throw err;
    }
    return { key: `events/${this.ownDeviceId}/${month}/${name}`, deviceId: this.ownDeviceId, month, name };
  }
}
