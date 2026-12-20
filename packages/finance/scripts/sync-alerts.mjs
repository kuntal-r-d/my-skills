#!/usr/bin/env node
/**
 * Read bank alert emails from Gmail (through connector-mcp's search_mail,
 * read-only) and queue their rows for review. The same job as the dashboard's
 * "Sync from Gmail" button, for the terminal and for a schedule.
 *
 *   npm run finance:sync-alerts -w @stock-buddy/finance -- [--since YYYY-MM-DD] [--home <dir>]
 *   npm run finance:sync-alerts -w @stock-buddy/finance -- --from YYYY-MM-DD [--to YYYY-MM-DD]
 *       [--sender <id>]... [--include-skipped] [--home <dir>]
 *
 * With --from, it fetches that period (To defaults to today) for every
 * sender, or the ones named, regardless of the cursors, which it never
 * moves. Messages already queued, booked or skipped are counted as "already
 * have"; --include-skipped brings back skipped rows and rows whose
 * transaction was deleted.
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
import { SENDER_PARSERS, defaultFinanceHome, fetchPeriod, openFinanceStore, planPeriodFetch, syncAlerts } from '../dist/index.js';

const USAGE =
  'usage: sync-alerts.mjs [--since YYYY-MM-DD] [--home <dir>]\n' +
  '       sync-alerts.mjs --from YYYY-MM-DD [--to YYYY-MM-DD] [--sender <id>]... [--include-skipped] [--home <dir>]\n' +
  `senders: ${SENDER_PARSERS.map((p) => p.id).join(', ')}\n`;

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        since: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
        sender: { type: 'string', multiple: true },
        'include-skipped': { type: 'boolean' },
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
  const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v);
  const period = values.from !== undefined || values.to !== undefined || values.sender !== undefined || values['include-skipped'];
  if ((values.since !== undefined && !isDate(values.since)) || (period && values.since !== undefined)) {
    process.stderr.write(USAGE);
    return 1;
  }
  if (period && (values.from === undefined || !isDate(values.from) || (values.to !== undefined && !isDate(values.to)))) {
    process.stderr.write(USAGE);
    return 1;
  }
  const senders = values.sender ?? [];
  const unknown = senders.filter((id) => !SENDER_PARSERS.some((p) => p.id === id));
  if (unknown.length) {
    process.stderr.write(`unknown sender: ${unknown.join(', ')}\n${USAGE}`);
    return 1;
  }
  const home = values.home ?? defaultFinanceHome();
  const { store, client, config } = openFinanceStore({ home });
  let last = '';
  const onProgress = (p) => {
    const line = p.waitingMs
      ? `${p.label}: Google rate limit, waiting ${Math.ceil(p.waitingMs / 1000)}s`
      : `${p.label}: ${p.counts.messages} messages, ${p.counts.queued} queued, ${p.counts.warnings} warnings`;
    if (line !== last) process.stdout.write(`${line}\n`);
    last = line;
  };
  const accountId = config.connector?.accountId ?? null;
  let report;
  if (period) {
    const to = values.to ?? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka' }).format(new Date());
    if (values.from > to) {
      process.stderr.write(`--from must not be after --to\n${USAGE}`);
      return 1;
    }
    const plan = planPeriodFetch(values.from, to, senders.length || SENDER_PARSERS.length, config.pacing?.callsPerMinute ?? 20);
    process.stdout.write(`Fetching ${values.from} to ${to}: ${plan.windows} windows of 7 days, about ${Math.ceil(plan.seconds / 60)} min at the pacing\n`);
    report = await fetchPeriod({ store, client, from: values.from, to, senders, includeSkipped: Boolean(values['include-skipped']), accountId, onProgress });
  } else {
    report = await syncAlerts({ store, client, since: values.since, accountId, onProgress });
  }
  const t = report.totals;
  process.stdout.write(
    `Gmail ${period ? 'period fetch' : 'sync'} ${report.status} in ${report.seconds}s: ${t.messages} messages, ${t.queued} rows queued, ${t.warnings} warnings, ` +
      `${t.skippedSecurity} security or promotional mails skipped, ${t.skippedOther} other mails skipped, ${t.alreadySeen} already have` +
      (period ? `, ${t.restored} brought back` : '') +
      '\n',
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
