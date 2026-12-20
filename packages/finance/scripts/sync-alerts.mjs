#!/usr/bin/env node
/**
 * Read bank alert emails from Gmail (through connector-mcp's search_mail,
 * read-only) and queue their rows for review. The same job as the dashboard's
 * "Sync from Gmail" button, for the terminal and for a schedule.
 *
 *   npm run finance:sync-alerts -w @stock-buddy/finance -- [--since YYYY-MM-DD] [--home <dir>]
 *
 * The store is the one finance.config.json describes under the finance home
 * ($IBUD_FINANCE_HOME, else the repository root; --home overrides). Each
 * sender resumes from its cursor; --since only sets the start of a sender
 * that has none (default: 30 days ago). Nothing is booked: rows wait on the
 * review screen.
 *
 * Prints counts, never a body, an amount or a payee. Exit 0 when done, 2 when
 * paused by a Google rate limit or stopped by an error (run it again to
 * resume), 1 for bad arguments. Needs the package built first
 * (`npm run build -w @stock-buddy/finance`).
 */

import { parseArgs } from 'node:util';
import { defaultFinanceHome, openFinanceStore, syncAlerts } from '../dist/index.js';

const USAGE = 'usage: sync-alerts.mjs [--since YYYY-MM-DD] [--home <dir>]\n';

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        since: { type: 'string' },
        home: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch {
    process.stderr.write(USAGE);
    return 1;
  }
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (values.since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(values.since)) {
    process.stderr.write(USAGE);
    return 1;
  }
  const home = values.home ?? defaultFinanceHome();
  const { store, client, config } = openFinanceStore({ home });
  let last = '';
  const report = await syncAlerts({
    store,
    client,
    since: values.since,
    accountId: config.connector?.accountId ?? null,
    onProgress: (p) => {
      const line = p.waitingMs
        ? `${p.label}: Google rate limit, waiting ${Math.ceil(p.waitingMs / 1000)}s`
        : `${p.label}: ${p.counts.messages} messages, ${p.counts.queued} queued, ${p.counts.warnings} warnings`;
      if (line !== last) process.stdout.write(`${line}\n`);
      last = line;
    },
  });
  const t = report.totals;
  process.stdout.write(
    `Gmail sync ${report.status} in ${report.seconds}s: ${t.messages} messages, ${t.queued} rows queued, ${t.warnings} warnings, ` +
      `${t.skippedSecurity} security or promotional mails skipped, ${t.skippedOther} other mails skipped, ${t.alreadySeen} already queued\n`,
  );
  if (report.error) process.stderr.write(`${report.error}\n`);
  const waiting = store.outboxSize();
  if (waiting) process.stdout.write(`${waiting} changes are waiting to sync to the store\n`);
  return report.status === 'done' ? 0 : 2;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    process.stderr.write(`sync-alerts: ${err instanceof Error ? err.message : 'failed'}\n`);
    process.exit(2);
  },
);
