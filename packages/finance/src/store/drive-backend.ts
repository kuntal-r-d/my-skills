/**
 * Segment files in Google Drive, through connector-mcp.
 *
 * Layout under the `Investment Buddy` root folder:
 *   events/<deviceId>/<YYYY-MM>/<ts>-<seq>.jsonl   one file per append, never edited
 *   devices/<deviceId>.json                       written once per device
 *
 * Only list_accounts, list_files, fetch_file_text, create_folder and
 * upload_file are called. Writes go only inside the root folder: every
 * create_folder and upload_file names a parent this backend found or created
 * under the root.
 *
 * Folders are held as both id forms (see connector/drive-ids.ts): list_files'
 * `folder` filter gets the native id, the write tools and fetch_file_text get
 * the qualified one.
 *
 * Listing. `listSegments` walks the whole tree (root, `events`, every device
 * folder, every month folder, every file page). `listRecent` is the routine
 * refresh: with the folder ids it remembers (`exportListing`, kept by the
 * store in its cache index) it makes one call per `events` folder for the
 * device folders, one call per device for the current month's files (plus one
 * for the device's month folders when that month's folder is not known yet),
 * and one name search per older month across Drive (segment names start with
 * YYYYMM), keeping only files whose parent is a month folder it knows.
 */

import type { ConnectorClient } from '../connector/client.js';
import { driveIdAccount, driveRef, type DriveRef } from '../connector/drive-ids.js';
import type { DeviceRecord, SegmentBackend, SegmentRef } from './backend.js';
import { isDeviceId, isMonth, isSegmentName, monthOfSegment } from './segments.js';

export const DEFAULT_ROOT_FOLDER_NAME = 'Investment Buddy';
const FETCH_MAX_LENGTH = 1_000_000;

interface DriveFile {
  id: string;
  nativeId?: string | null;
  name: string;
  isFolder?: boolean;
  mimeType?: string;
  /** The parent's native id (list_files results). */
  folderId?: string | null;
}

/** Folder ids the backend has learnt, so a routine refresh does not look them up again. */
export interface DriveListing {
  version: 1;
  accountId: string | null;
  root: DriveRef | null;
  /** Every `events` folder under the root, by id; null until looked up. */
  events: DriveRef[] | null;
  /** Device folders, each under the `events` folder named by native id. */
  devices: { name: string; ref: DriveRef; parent: string }[];
  /** Month folders, each under the device folder named by native id. */
  months: { device: string; month: string; ref: DriveRef; parent: string }[];
}

function isRef(value: unknown): value is DriveRef {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as DriveRef).id === 'string' &&
    (value as DriveRef).id !== '' &&
    typeof (value as DriveRef).nativeId === 'string' &&
    (value as DriveRef).nativeId !== ''
  );
}

/** A listing from the cache index, or null when it is not one this version wrote. */
function listingOf(value: unknown): DriveListing | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Partial<DriveListing>;
  if (v.version !== 1 || !Array.isArray(v.devices) || !Array.isArray(v.months)) return null;
  if (v.root !== null && !isRef(v.root)) return null;
  if (v.events !== null && (!Array.isArray(v.events) || !v.events.every(isRef))) return null;
  const devicesOk = v.devices.every((d) => d && typeof d.name === 'string' && isDeviceId(d.name) && isRef(d.ref) && typeof d.parent === 'string');
  const monthsOk = v.months.every(
    (m) => m && typeof m.device === 'string' && isMonth(m.month) && isRef(m.ref) && typeof m.parent === 'string',
  );
  if (!devicesOk || !monthsOk) return null;
  return structuredClone(v as DriveListing);
}

interface ListFilesResult {
  files: DriveFile[];
  nextPageToken?: string | null;
}

export interface DriveLocation {
  accountId: string;
  /** The root folder's id as connector-mcp returned it (qualified). */
  rootFolderId: string;
}

export interface DriveBackendOptions {
  client: ConnectorClient;
  deviceId: string;
  accountId?: string | null;
  rootFolderName?: string;
  /** The recorded root folder: either id form is accepted. */
  rootFolderId?: string | null;
  /** Called once the account and root folder are known, so they can be recorded in the local config. */
  onResolved?: (location: DriveLocation) => void;
}

const FOLDER_MIME = 'application/vnd.google-apps.folder';

function isFolder(f: DriveFile): boolean {
  return f.isFolder === true || f.mimeType === FOLDER_MIME;
}

function byId(a: DriveFile, b: DriveFile): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export class DriveBackend implements SegmentBackend {
  readonly kind = 'connector' as const;
  private accountId: string | null;
  private rootFolder: DriveRef | null;
  private readonly rootName: string;
  private readonly folderMemo = new Map<string, DriveRef>();
  private eventsFolders: DriveRef[] | null = null;
  private devices: DriveListing['devices'] = [];
  private months: DriveListing['months'] = [];

  constructor(private readonly options: DriveBackendOptions) {
    if (!isDeviceId(options.deviceId)) throw new Error(`not a device id: "${options.deviceId}"`);
    this.accountId = options.accountId ?? null;
    this.rootFolder = options.rootFolderId ? driveRef({ id: options.rootFolderId }) : null;
    const rootAccount = options.rootFolderId ? driveIdAccount(options.rootFolderId) : null;
    if (rootAccount !== null && this.accountId !== null && rootAccount !== this.accountId) {
      throw new Error('connector.rootFolderId in finance.config.json belongs to a different account than connector.accountId');
    }
    this.rootName = options.rootFolderName ?? DEFAULT_ROOT_FOLDER_NAME;
  }

  private async account(): Promise<string> {
    if (this.accountId) return this.accountId;
    const { accounts } = await this.options.client.call<{ accounts: { id: string; provider: string }[] }>('list_accounts', {});
    const google = (accounts ?? []).filter((a) => a.provider === 'google');
    if (google.length !== 1) {
      throw new Error(
        `connector-mcp has ${google.length} Google accounts; set connector.accountId in finance.config.json to the one to use`,
      );
    }
    this.accountId = google[0].id;
    return this.accountId;
  }

  /** list_files, every page. `folder` is sent as its native id, the only form list_files accepts. */
  private async list(args: { folder?: DriveRef; name?: string; type?: 'folder' }): Promise<DriveFile[]> {
    const accountId = await this.account();
    const { folder, ...filters } = args;
    const out: DriveFile[] = [];
    let pageToken: string | undefined;
    do {
      const page = await this.options.client.call<ListFilesResult>('list_files', {
        accountId,
        ...filters,
        ...(folder ? { folder: folder.nativeId } : {}),
        maxResults: 100,
        ...(pageToken ? { pageToken } : {}),
      });
      out.push(...(page.files ?? []));
      pageToken = page.nextPageToken ?? undefined;
    } while (pageToken);
    return out;
  }

  private async root(): Promise<DriveRef> {
    if (this.rootFolder) return this.rootFolder;
    const accountId = await this.account();
    const matches = (await this.list({ name: this.rootName, type: 'folder' })).filter(
      (f) => isFolder(f) && f.name === this.rootName,
    );
    if (matches.length > 1) {
      throw new Error(
        `Drive has ${matches.length} folders named "${this.rootName}"; set connector.rootFolderId in finance.config.json to the one to use`,
      );
    }
    if (matches.length === 1) {
      this.rootFolder = driveRef(matches[0]);
    } else {
      const created = await this.options.client.call<DriveFile>('create_folder', { accountId, name: this.rootName });
      this.rootFolder = driveRef(created);
    }
    this.options.onResolved?.({ accountId, rootFolderId: this.rootFolder.id });
    return this.rootFolder;
  }

  /** Every folder of this name directly under the parent (two devices may have created one each). */
  private async folders(parent: DriveRef, name: string): Promise<DriveRef[]> {
    return (await this.list({ folder: parent, name, type: 'folder' }))
      .filter((f) => isFolder(f) && f.name === name)
      .sort(byId)
      .map(driveRef);
  }

  /** A folder of this name under the parent, from what the listing remembered. */
  private remembered(parent: DriveRef, name: string): DriveRef | null {
    if (this.rootFolder && parent.nativeId === this.rootFolder.nativeId && name === 'events') {
      return this.eventsFolders && this.eventsFolders.length ? this.eventsFolders[0] : null;
    }
    const device = this.devices.find((d) => d.parent === parent.nativeId && d.name === name);
    if (device) return device.ref;
    const month = this.months.find((m) => m.parent === parent.nativeId && m.month === name);
    return month ? month.ref : null;
  }

  /** The folder to write into: the first existing one by id, else a new one. */
  private async folderForWrite(parent: DriveRef, name: string): Promise<DriveRef> {
    const key = `${parent.nativeId}/${name}`;
    const memo = this.folderMemo.get(key) ?? this.remembered(parent, name);
    if (memo) {
      this.folderMemo.set(key, memo);
      return memo;
    }
    const existing = await this.folders(parent, name);
    let folder: DriveRef;
    if (existing.length) {
      folder = existing[0];
    } else {
      const created = await this.options.client.call<DriveFile>('create_folder', {
        accountId: await this.account(),
        name,
        parentFolderId: parent.id,
      });
      folder = driveRef(created);
    }
    this.folderMemo.set(key, folder);
    return folder;
  }

  private async upload(parent: DriveRef, filename: string, mimeType: string, text: string): Promise<string> {
    const result = await this.options.client.call<{ id: string }>('upload_file', {
      accountId: await this.account(),
      filename,
      mimeType,
      content: Buffer.from(text, 'utf8').toString('base64'),
      parentFolderId: parent.id,
    });
    return result.id;
  }

  // -------------------------------------------------------------------------
  // Remembered folders
  // -------------------------------------------------------------------------

  exportListing(): DriveListing {
    return structuredClone({
      version: 1 as const,
      accountId: this.accountId,
      root: this.rootFolder,
      events: this.eventsFolders,
      devices: this.devices,
      months: this.months,
    });
  }

  importListing(state: unknown): void {
    const listing = listingOf(state);
    if (!listing || !listing.root) return;
    // Only for the same account and root folder as configured; otherwise it is about another tree.
    if (this.accountId !== null && listing.accountId !== null && listing.accountId !== this.accountId) return;
    if (this.rootFolder !== null && listing.root.nativeId !== this.rootFolder.nativeId) return;
    this.accountId = this.accountId ?? listing.accountId;
    this.rootFolder = this.rootFolder ?? listing.root;
    this.eventsFolders = listing.events;
    this.devices = listing.devices;
    this.months = listing.months;
  }

  private rememberDevice(ref: DriveRef, name: string, parent: DriveRef): void {
    if (this.devices.some((d) => d.ref.nativeId === ref.nativeId)) return;
    this.devices.push({ name, ref, parent: parent.nativeId });
    this.devices.sort((a, b) => (a.ref.nativeId < b.ref.nativeId ? -1 : a.ref.nativeId > b.ref.nativeId ? 1 : 0));
  }

  private rememberMonth(ref: DriveRef, month: string, device: { name: string; ref: DriveRef }): void {
    if (this.months.some((m) => m.ref.nativeId === ref.nativeId)) return;
    this.months.push({ device: device.name, month, ref, parent: device.ref.nativeId });
    this.months.sort((a, b) => (a.ref.nativeId < b.ref.nativeId ? -1 : a.ref.nativeId > b.ref.nativeId ? 1 : 0));
  }

  /** The `events` folders, looked up once and then remembered. */
  private async eventsList(root: DriveRef): Promise<DriveRef[]> {
    if (this.eventsFolders && this.eventsFolders.length) return this.eventsFolders;
    this.eventsFolders = await this.folders(root, 'events');
    return this.eventsFolders;
  }

  /** Lists a device folder's month folders and remembers them. */
  private async learnMonths(device: { name: string; ref: DriveRef }): Promise<void> {
    for (const f of await this.list({ folder: device.ref, type: 'folder' })) {
      if (isFolder(f) && isMonth(f.name)) this.rememberMonth(driveRef(f), f.name, device);
    }
  }

  private segmentsIn(files: DriveFile[], device: string, month: string): SegmentRef[] {
    return files
      .filter((f) => !isFolder(f) && isSegmentName(f.name))
      .map((f) => ({ key: f.id, deviceId: device, month, name: f.name }));
  }

  async registerDevice(record: DeviceRecord): Promise<void> {
    if (record.deviceId !== this.options.deviceId) throw new Error('a device registers only itself');
    const devices = await this.folderForWrite(await this.root(), 'devices');
    const name = `${record.deviceId}.json`;
    const present = (await this.list({ folder: devices, name })).some((f) => f.name === name && !isFolder(f));
    if (present) return;
    await this.upload(devices, name, 'application/json', `${JSON.stringify(record, null, 2)}\n`);
  }

  async listSegments(): Promise<SegmentRef[]> {
    const root = await this.root();
    const refs: SegmentRef[] = [];
    const eventsFolders = await this.folders(root, 'events');
    // The walk sees everything, so what it finds replaces what was remembered.
    this.eventsFolders = eventsFolders;
    this.devices = [];
    this.months = [];
    for (const events of eventsFolders) {
      const deviceFolders = (await this.list({ folder: events, type: 'folder' })).filter((f) => isFolder(f) && isDeviceId(f.name));
      for (const deviceFile of deviceFolders) {
        const device = { name: deviceFile.name, ref: driveRef(deviceFile) };
        this.rememberDevice(device.ref, device.name, events);
        const months = (await this.list({ folder: device.ref, type: 'folder' })).filter((f) => isFolder(f) && isMonth(f.name));
        for (const monthFile of months) {
          const month = driveRef(monthFile);
          this.rememberMonth(month, monthFile.name, device);
          refs.push(...this.segmentsIn(await this.list({ folder: month }), device.name, monthFile.name));
        }
      }
    }
    return refs;
  }

  async listRecent(months: readonly string[]): Promise<SegmentRef[]> {
    const [current, ...older] = months;
    if (!current || !isMonth(current) || !older.every(isMonth)) throw new Error('listRecent needs YYYY-MM months, newest first');
    const root = await this.root();
    const refs: SegmentRef[] = [];
    // Device folders: one call per events folder (usually one), so a new device is seen.
    for (const events of await this.eventsList(root)) {
      for (const f of await this.list({ folder: events, type: 'folder' })) {
        if (isFolder(f) && isDeviceId(f.name)) this.rememberDevice(driveRef(f), f.name, events);
      }
    }
    // The current month: one call per device for its files.
    for (const device of [...this.devices]) {
      let folder = this.months.find((m) => m.parent === device.ref.nativeId && m.month === current);
      if (!folder) {
        await this.learnMonths(device);
        folder = this.months.find((m) => m.parent === device.ref.nativeId && m.month === current);
      }
      if (folder) refs.push(...this.segmentsIn(await this.list({ folder: folder.ref }), device.name, current));
    }
    // Older months: one name search per month across Drive, kept only inside known month folders.
    for (const month of older) {
      const known = new Map(this.months.filter((m) => m.month === month).map((m) => [m.ref.nativeId, m]));
      if (!known.size) continue;
      for (const f of await this.list({ name: month.replace('-', '') })) {
        const parent = typeof f.folderId === 'string' ? known.get(f.folderId) : undefined;
        if (!parent || isFolder(f) || !isSegmentName(f.name)) continue;
        refs.push({ key: f.id, deviceId: parent.device, month, name: f.name });
      }
    }
    return refs;
  }

  async readSegment(ref: SegmentRef): Promise<string> {
    const result = await this.options.client.call<{
      extractedText: string | null;
      textExtractionStatus: string;
      truncated?: boolean;
    }>('fetch_file_text', { accountId: await this.account(), fileId: ref.key, maxLength: FETCH_MAX_LENGTH });
    if (result.textExtractionStatus !== 'SUCCESS' || typeof result.extractedText !== 'string') {
      throw new Error(`segment ${ref.name} could not be read from Drive (${result.textExtractionStatus})`);
    }
    if (result.truncated) throw new Error(`segment ${ref.name} came back truncated from Drive`);
    return result.extractedText;
  }

  async writeSegment(name: string, text: string): Promise<SegmentRef> {
    if (!isSegmentName(name)) throw new Error(`not a segment name: "${name}"`);
    const month = monthOfSegment(name);
    const root = await this.root();
    const events = await this.folderForWrite(root, 'events');
    if (!this.eventsFolders?.some((e) => e.nativeId === events.nativeId)) this.eventsFolders = [...(this.eventsFolders ?? []), events];
    const device = await this.folderForWrite(events, this.options.deviceId);
    this.rememberDevice(device, this.options.deviceId, events);
    const monthFolder = await this.folderForWrite(device, month);
    this.rememberMonth(monthFolder, month, { name: this.options.deviceId, ref: device });
    const id = await this.upload(monthFolder, name, 'application/x-ndjson', text);
    return { key: id, deviceId: this.options.deviceId, month, name };
  }
}
