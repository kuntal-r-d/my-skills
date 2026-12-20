/**
 * Holdings on the finance store: each holding is a `holding` entity whose
 * payload is the whole Holding record.
 */

import { existsSync, statSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { loadHoldings } from '../holdings-file.js';
import type { Holding } from '../holdings.js';
import { entitiesOf, type EventPayload } from './events.js';
import type { FinanceStoreApi, ReadResult } from './store.js';

/** The importBatch id that marks the round 1 holdings file as imported. */
export const LEGACY_HOLDINGS_BATCH = 'legacy-holdings-file';

export function holdingsOf(result: ReadResult): Holding[] {
  return entitiesOf<Holding>(result.state, 'holding');
}

export async function readHoldings(store: FinanceStoreApi): Promise<Holding[]> {
  return holdingsOf(await store.readAll());
}

export async function putHoldings(store: FinanceStoreApi, holdings: readonly Holding[]) {
  return store.append(
    holdings.map((h) => ({ entity: 'holding' as const, op: 'put' as const, payload: h as unknown as EventPayload })),
  );
}

export interface LegacyImportResult {
  imported: number;
  skipped: number;
  alreadyDone: boolean;
}

/**
 * Imports a round 1 `holdings.json` (the file or the folder holding it) once.
 * Holdings already in the store are left as they are.
 */
export async function importLegacyHoldings(store: FinanceStoreApi, path: string, now: () => Date = () => new Date()): Promise<LegacyImportResult> {
  const before = await store.readAll();
  if (before.state.importBatch.has(LEGACY_HOLDINGS_BATCH)) return { imported: 0, skipped: 0, alreadyDone: true };
  if (!existsSync(path)) throw new Error(`no holdings file at ${path}`);
  const dir = statSync(path).isDirectory() ? path : dirname(path);
  if (!statSync(path).isDirectory() && basename(path) !== 'holdings.json') throw new Error(`${path} is not a holdings.json`);
  const legacy = loadHoldings(dir);
  const fresh = legacy.filter((h) => !before.state.holding.has(h.id));
  await store.append([
    ...fresh.map((h) => ({ entity: 'holding' as const, op: 'put' as const, payload: h as unknown as EventPayload })),
    {
      entity: 'importBatch',
      op: 'put',
      payload: {
        id: LEGACY_HOLDINGS_BATCH,
        source: 'round 1 holdings.json',
        importedAt: now().toISOString(),
        imported: fresh.length,
        skipped: legacy.length - fresh.length,
      },
    },
  ]);
  return { imported: fresh.length, skipped: legacy.length - fresh.length, alreadyDone: false };
}
