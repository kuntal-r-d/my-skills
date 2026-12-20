#!/usr/bin/env node
/**
 * Load holdings from an ibud-seed.json into the local finance folder.
 *
 *   node packages/finance/scripts/seed-holdings.mjs <path/to/ibud-seed.json> [--data-dir <dir>]
 *
 * The folder defaults to $IBUD_FINANCE_DATA_DIR, else `.finance-data/` at the
 * repository root (ignored by git). Prints counts and the file written, never
 * an amount. Needs the package built first (`npm run build -w @stock-buddy/finance`).
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { defaultFinanceDataDir, holdingsFromSeed, saveHoldings } from '../dist/index.js';

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'data-dir': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write('usage: seed-holdings.mjs <ibud-seed.json> [--data-dir <dir>]\n');
    return 0;
  }
  if (positionals.length !== 1) {
    process.stderr.write('usage: seed-holdings.mjs <ibud-seed.json> [--data-dir <dir>]\n');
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
  const dir = values['data-dir'] ? resolve(values['data-dir']) : defaultFinanceDataDir();
  const file = saveHoldings(dir, holdings);
  const unconfirmed = holdings.filter((h) => h.status === 'unconfirmed').length;
  process.stdout.write(
    `wrote ${holdings.length} holdings (${unconfirmed} unconfirmed) to ${file}\n`,
  );
  return 0;
}

process.exitCode = main();
