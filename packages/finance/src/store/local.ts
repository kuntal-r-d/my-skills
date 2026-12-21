/**
 * This device's local side of the store: `finance.config.json` (backend,
 * Drive folder id, pacing, and this device's id) and the `.finance-cache/`
 * folder. Both live at the repository root by default, outside git; the
 * IBUD_FINANCE_HOME environment variable moves them.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  createConnectorClient,
  type FetchLike,
  type PacedConnectorClient,
  type PacingOptions,
  type TokenProvider,
} from '../connector/client.js';
import { findRepoRoot } from '../holdings-file.js';
import { FolderBackend, type SegmentBackend } from './backend.js';
import { DriveBackend } from './drive-backend.js';
import { isDeviceId } from './segments.js';
import { FinanceStore, type LocalFirstOptions, type StoreLogger } from './store.js';

export const CONFIG_FILE = 'finance.config.json';
export const CACHE_DIR = '.finance-cache';
export const FINANCE_HOME_ENV = 'IBUD_FINANCE_HOME';

export interface FinanceConfig {
  /** This device; generated once, never changed. */
  deviceId: string;
  backend: 'connector' | 'folder';
  folder?: { root?: string };
  connector?: {
    baseUrl?: string;
    accountId?: string | null;
    rootFolderId?: string | null;
    rootFolderName?: string;
  };
  pacing?: Partial<PacingOptions>;
  maxFutureSkewMs?: number;
  /** A round 1 holdings.json (or its folder) to import once into the store. */
  importHoldingsFrom?: string | null;
  deviceLabel?: string;
  /** First day of the week for the ledger views: 0 Sunday to 6 Saturday (default 6). */
  weekStartsOn?: number;
  /** Legacy: moved into the store (a `setting` entity) by migrateAlertSettings and then removed from this file. */
  pensionFundingAccountId?: string | null;
}

/** $IBUD_FINANCE_HOME, else the repository root above `start`. */
export function defaultFinanceHome(start: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env[FINANCE_HOME_ENV]?.trim();
  return fromEnv ? resolve(fromEnv) : findRepoRoot(start);
}

export function newDeviceId(): string {
  return `dev-${randomBytes(6).toString('hex')}`;
}

function writeConfig(home: string, config: FinanceConfig): void {
  mkdirSync(home, { recursive: true });
  const path = join(home, CONFIG_FILE);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** Reads finance.config.json, creating it (with a new device id) when missing. */
export function loadOrCreateConfig(home: string, defaults: Partial<FinanceConfig> = {}): FinanceConfig {
  const path = join(home, CONFIG_FILE);
  if (existsSync(path)) {
    const config = JSON.parse(readFileSync(path, 'utf8')) as FinanceConfig;
    if (!isDeviceId(config.deviceId)) throw new Error(`${path}: deviceId is missing or malformed`);
    if (config.backend !== 'connector' && config.backend !== 'folder') throw new Error(`${path}: backend must be "connector" or "folder"`);
    return config;
  }
  const config: FinanceConfig = { backend: 'connector', ...defaults, deviceId: newDeviceId() };
  writeConfig(home, config);
  return config;
}

/** Merges a change into finance.config.json; the device id never changes. */
export function updateConfig(home: string, change: (config: FinanceConfig) => FinanceConfig): FinanceConfig {
  const current = loadOrCreateConfig(home);
  const next = { ...change(structuredClone(current)), deviceId: current.deviceId };
  writeConfig(home, next);
  return next;
}

export interface OpenStoreOptions {
  home?: string;
  /** Never call the backend: appends wait in the outbox for the dashboard to upload. */
  offline?: boolean;
  logger?: StoreLogger;
  env?: NodeJS.ProcessEnv;
  /** For tests: the connector transport and token. */
  fetch?: FetchLike;
  token?: TokenProvider;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Defaults for a config created by this call. */
  defaults?: Partial<FinanceConfig>;
  /** Reads from the local cache, Drive refreshed in the background (the dashboard). */
  localFirst?: boolean | LocalFirstOptions;
}

export interface OpenedStore {
  store: FinanceStore;
  config: FinanceConfig;
  home: string;
  /**
   * The one paced connector client of this process, at low priority, for the
   * Gmail alert sync. The Drive backend uses the same client at high
   * priority, so together they stay inside one pacing budget and the store's
   * refresh goes first. Nothing is called until something uses it.
   */
  client: PacedConnectorClient;
}

export function openFinanceStore(options: OpenStoreOptions = {}): OpenedStore {
  const env = options.env ?? process.env;
  const home = options.home ?? defaultFinanceHome(process.cwd(), env);
  const config = loadOrCreateConfig(home, options.defaults);
  const client = createConnectorClient({
    baseUrl: config.connector?.baseUrl,
    pacing: config.pacing,
    fetch: options.fetch,
    token: options.token,
    now: options.now,
    sleep: options.sleep,
  });
  let backend: SegmentBackend;
  if (config.backend === 'folder') {
    const root = config.folder?.root ? resolve(home, config.folder.root) : join(home, '.finance-data', 'store');
    backend = new FolderBackend(root, config.deviceId);
  } else {
    backend = new DriveBackend({
      client: client.withPriority('high'),
      deviceId: config.deviceId,
      accountId: config.connector?.accountId ?? null,
      rootFolderId: config.connector?.rootFolderId ?? null,
      rootFolderName: config.connector?.rootFolderName,
      onResolved: ({ accountId, rootFolderId }) => {
        updateConfig(home, (c) => ({ ...c, connector: { ...c.connector, accountId, rootFolderId } }));
      },
    });
  }
  const store = new FinanceStore({
    backend,
    deviceId: config.deviceId,
    cacheDir: join(home, CACHE_DIR),
    offline: options.offline,
    logger: options.logger,
    now: options.now,
    maxFutureSkewMs: config.maxFutureSkewMs,
    deviceLabel: config.deviceLabel,
    localFirst: options.localFirst,
  });
  return { store, config, home, client: client.withPriority('low') };
}
