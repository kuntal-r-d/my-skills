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

  /** The folder to write into: the first existing one by id, else a new one. */
  private async folderForWrite(parent: DriveRef, name: string): Promise<DriveRef> {
    const key = `${parent.nativeId}/${name}`;
    const memo = this.folderMemo.get(key);
    if (memo) return memo;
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
    for (const events of await this.folders(root, 'events')) {
      const deviceFolders = (await this.list({ folder: events, type: 'folder' })).filter((f) => isFolder(f) && isDeviceId(f.name));
      for (const device of deviceFolders) {
        const months = (await this.list({ folder: driveRef(device), type: 'folder' })).filter((f) => isFolder(f) && isMonth(f.name));
        for (const month of months) {
          for (const file of await this.list({ folder: driveRef(month) })) {
            if (isFolder(file) || !isSegmentName(file.name)) continue;
            refs.push({ key: file.id, deviceId: device.name, month: month.name, name: file.name });
          }
        }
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
    const events = await this.folderForWrite(await this.root(), 'events');
    const device = await this.folderForWrite(events, this.options.deviceId);
    const monthFolder = await this.folderForWrite(device, month);
    const id = await this.upload(monthFolder, name, 'application/x-ndjson', text);
    return { key: id, deviceId: this.options.deviceId, month, name };
  }
}
