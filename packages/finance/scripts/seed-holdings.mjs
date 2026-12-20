#!/usr/bin/env node
/**
 * Load holdings from an ibud-seed.json into the finance store.
 *
 *   node packages/finance/scripts/seed-holdings.mjs <path/to/ibud-seed.json> [--home <dir>]
 *
 * The store is the one finance.config.json describes under the finance home
 * ($IBUD_FINANCE_HOME, else the repository root; --home overrides). With the
 * Google Drive backend this script makes no network call: the holdings wait in
 * the local outbox and the dashboard uploads them on its next read. With the
 * folder backend they are written straight to the folder.
 *
 * Prints counts, never an amount. Needs the package built first
 * (`npm run build -w @stock-buddy/finance`).
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { defaultFinanceHome, holdingsFromSeed, loadOrCreateConfig, openFinanceStore, putHoldings } from '../dist/index.js';

const USAGE = 'usage: seed-holdings.mjs <ibud-seed.json> [--home <dir>]\n';

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      home: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (positionals.length !== 1) {
    process.stderr.write(USAGE);
    return 1;
  }
  const seedPath = resolve(positionals[0]);
  let seed;
  try {
    seed = JSON.parse(readFileSync(seedPath, 'utf8'));
  } catch (err) {
    process.stderr.write(`cannot read seed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 3;
  }
  let holdings;
  try {
    holdings = holdingsFromSeed(seed);
  } catch (err) {
    process.stderr.write(`invalid seed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  const home = values.home ? resolve(values.home) : defaultFinanceHome();
  const config = loadOrCreateConfig(home);
  const { store } = openFinanceStore({ home, offline: config.backend === 'connector' });
  const result = await putHoldings(store, holdings);
  const unconfirmed = holdings.filter((h) => h.status === 'unconfirmed').length;
  const where = result.queued
    ? 'queued in the outbox; the dashboard uploads them to Google Drive on its next read'
    : `written to the ${config.backend} store`;
  process.stdout.write(`${holdings.length} holdings (${unconfirmed} unconfirmed) ${where} (device ${store.deviceId()})\n`);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`seed failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
  },
);
