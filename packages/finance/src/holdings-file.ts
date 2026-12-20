/**
 * The round 1 local holdings file: one JSON file in a local finance folder
 * that git ignores. Holdings now live in the finance store; this file is read
 * only to import a round 1 folder once (importLegacyHoldings).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Holding } from './holdings.js';

export const HOLDINGS_FILE = 'holdings.json';
export const FINANCE_DATA_DIR = '.finance-data';
export const FINANCE_DATA_ENV = 'IBUD_FINANCE_DATA_DIR';

/**
 * The repository root above `start`: the nearest directory whose
 * package.json declares workspaces. Falls back to `start` itself.
 */
export function findRepoRoot(start: string): string {
  let dir = resolve(start);
  for (;;) {
    const pkg = join(dir, 'package.json');
    if (existsSync(pkg)) {
      try {
        const parsed = JSON.parse(readFileSync(pkg, 'utf8')) as { workspaces?: unknown };
        if (parsed.workspaces) return dir;
      } catch {
        // Not a readable package.json; keep walking up.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return resolve(start);
    dir = parent;
  }
}

/** The finance folder: $IBUD_FINANCE_DATA_DIR, else `.finance-data/` at the repo root. */
export function defaultFinanceDataDir(start: string = process.cwd()): string {
  const fromEnv = process.env[FINANCE_DATA_ENV];
  if (fromEnv && fromEnv.trim()) return resolve(fromEnv);
  return join(findRepoRoot(start), FINANCE_DATA_DIR);
}

interface HoldingsFile {
  schemaVersion: 1;
  holdings: Holding[];
}

export function loadHoldings(dir: string): Holding[] {
  const file = join(dir, HOLDINGS_FILE);
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<HoldingsFile>;
  if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.holdings)) {
    throw new Error(`${file}: not a holdings file (schemaVersion 1)`);
  }
  return parsed.holdings;
}

export function saveHoldings(dir: string, holdings: readonly Holding[]): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, HOLDINGS_FILE);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const body: HoldingsFile = { schemaVersion: 1, holdings: [...holdings] };
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return file;
}
