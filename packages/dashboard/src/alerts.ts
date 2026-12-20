/**
 * Investment Buddy review screen: "Sync from Gmail" and the queue of rows the
 * bank alerts gave, which Kuntal edits, accepts or skips. Nothing reaches the
 * ledger until he accepts it. The sync reads Gmail through connector-mcp's
 * search_mail only; this module logs counts, never a body, amount or payee.
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import { join } from 'node:path';
import {
  INSTITUTION_LABELS,
  LedgerInputError,
  acceptItems,
  addRule,
  createAccountForItem,
  deleteRule,
  editItems,
  entitiesOf,
  lastAlertSync,
  mapAccount,
  queueOf,
  skipItems,
  syncAlerts,
  type ConnectorClient,
  type FinanceStore,
  type ItemEdit,
  type PacingStatus,
  type QueueRow,
  type ReviewItem,
  type SyncCursor,
  type SyncProgress,
  type SyncReport,
} from '@stock-buddy/finance';
import { handle, money } from './investments.js';

export interface AlertsRouterOptions {
  store: FinanceStore;
  client: ConnectorClient & { pacing?: () => PacingStatus };
  /** connector.accountId from finance.config.json, when set. */
  accountId?: string | null;
  publicDir: string;
  /** Injectable for tests: the sync job itself. */
  sync?: typeof syncAlerts;
}

interface JobState {
  running: boolean;
  startedAt: string | null;
  progress: SyncProgress | null;
  last: SyncReport | null;
}

function presentProgress(p: SyncProgress | null) {
  if (!p) return null;
  return {
    sender: p.label,
    windowFrom: p.windowFrom,
    windowTo: p.windowTo,
    counts: p.counts,
    callsInLastMinute: p.pacing?.callsInLastMinute ?? null,
    waitingSeconds: p.waitingMs === null ? null : Math.ceil(p.waitingMs / 1000),
  };
}

function presentRow(r: QueueRow, accountNames: Map<string, string>) {
  const i = r.item;
  return {
    id: i.id,
    messageId: i.messageId,
    institution: i.institution,
    institutionLabel: INSTITUTION_LABELS[i.institution],
    date: i.date,
    time: i.time,
    amount: i.amountMinor === null ? null : money(i.amountMinor),
    foreign: i.parsed?.foreign ?? null,
    direction: i.direction,
    kind: i.kind,
    payee: i.payee,
    note: i.note,
    description: i.parsed?.description ?? '',
    channel: i.parsed?.channel ?? null,
    accountTail: i.parsed?.accountTail ?? null,
    accountType: i.parsed?.accountType ?? null,
    accountId: r.accountId,
    accountName: r.accountId ? (accountNames.get(r.accountId) ?? null) : null,
    accountMatch: r.match.reason,
    toAccountId: i.toAccountId,
    categoryId: r.categoryId,
    categoryChosen: i.categoryId !== null,
    suggestion: r.suggestion,
    duplicateOf: r.duplicateOf
      ? { id: r.duplicateOf.id, date: r.duplicateOf.date, payee: r.duplicateOf.payee, amount: money(r.duplicateOf.amountMinor) }
      : null,
    warnings: i.warnings,
  };
}

function presentWarning(i: ReviewItem) {
  return { id: i.id, messageId: i.messageId, institution: i.institution, institutionLabel: INSTITUTION_LABELS[i.institution], warnings: i.warnings, queuedAt: i.queuedAt };
}

function body(req: Request): Record<string, unknown> {
  return (req.body ?? {}) as Record<string, unknown>;
}

function ids(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new LedgerInputError('ids must be a list of row ids');
  return value as string[];
}

function edits(value: unknown): Record<string, ItemEdit> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new LedgerInputError('edits must be an object keyed by row id');
  return value as Record<string, ItemEdit>;
}

export function createAlertsRouter(options: AlertsRouterOptions): Router {
  const router = Router();
  const { store, client } = options;
  const run = options.sync ?? syncAlerts;
  const job: JobState = { running: false, startedAt: null, progress: null, last: null };

  router.get('/review', (_req: Request, res: Response) => {
    res.sendFile(join(options.publicDir, 'review.html'));
  });

  const jobPayload = () => ({
    running: job.running,
    startedAt: job.startedAt,
    progress: presentProgress(job.progress),
    last: job.last,
  });

  router.get(
    '/api/alerts',
    handle(async (_req, res) => {
      const read = await store.readAll();
      const queue = queueOf(read);
      const accountNames = new Map(queue.view.ledger.accounts.map((a) => [a.id, a.name]));
      res.json({
        rows: queue.rows.map((r) => presentRow(r, accountNames)),
        warnings: queue.warnings.map(presentWarning),
        counts: queue.counts,
        rules: queue.rules,
        accounts: queue.view.ledger.accounts.map((a) => ({ id: a.id, name: a.name, institution: a.institution, kind: a.kind, last4: a.last4 })),
        categories: queue.view.ledger.categories.map((c) => ({ id: c.id, name: c.name, kind: c.kind, parentId: c.parentId })),
        lastSync: lastAlertSync(entitiesOf<SyncCursor>(read.state, 'syncCursor')),
        job: jobPayload(),
        store: { waiting: read.sync.outbox, offline: read.sync.offline },
      });
    }),
  );

  router.get('/api/alerts/sync', (_req: Request, res: Response) => {
    res.json(jobPayload());
  });

  router.post(
    '/api/alerts/sync',
    handle(async (req, res) => {
      if (job.running) {
        res.status(409).json({ error: 'a sync is already running', ...jobPayload() });
        return;
      }
      const since = typeof body(req).since === 'string' && body(req).since !== '' ? String(body(req).since) : undefined;
      if (since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new LedgerInputError('since must be YYYY-MM-DD');
      job.running = true;
      job.startedAt = new Date().toISOString();
      job.progress = null;
      // The job runs in the background; the page polls GET /api/alerts/sync.
      run({ store, client, since, accountId: options.accountId ?? null, onProgress: (p) => (job.progress = p) })
        .then((report) => {
          job.last = report;
          const t = report.totals;
          console.log(
            `Investment Buddy: Gmail sync ${report.status} in ${report.seconds}s: ${t.messages} messages, ${t.queued} rows queued, ${t.warnings} warnings, ${t.skippedSecurity} security mails skipped`,
          );
        })
        .catch((err: unknown) => {
          job.last = null;
          console.warn(`Investment Buddy: Gmail sync stopped: ${err instanceof Error ? err.message : 'unknown error'}`);
        })
        .finally(() => {
          job.running = false;
        });
      res.status(202).json(jobPayload());
    }),
  );

  router.post(
    '/api/alerts/accept',
    handle(async (req, res) => {
      res.json(await acceptItems(store, ids(body(req).ids), edits(body(req).edits)));
    }),
  );

  router.post(
    '/api/alerts/skip',
    handle(async (req, res) => {
      res.json(await skipItems(store, ids(body(req).ids)));
    }),
  );

  router.post(
    '/api/alerts/edit',
    handle(async (req, res) => {
      res.json({ edited: await editItems(store, edits(body(req).edits)) });
    }),
  );

  router.post(
    '/api/alerts/:id/map',
    handle(async (req, res) => {
      const accountId = body(req).accountId;
      if (typeof accountId !== 'string' || !accountId) throw new LedgerInputError('accountId is required');
      res.json({ mapped: await mapAccount(store, String(req.params.id), accountId) });
    }),
  );

  router.post(
    '/api/alerts/:id/account',
    handle(async (req, res) => {
      res.status(201).json({ id: await createAccountForItem(store, String(req.params.id), body(req)) });
    }),
  );

  router.post(
    '/api/alerts/rules',
    handle(async (req, res) => {
      res.status(201).json(await addRule(store, body(req)));
    }),
  );

  router.delete(
    '/api/alerts/rules/:id',
    handle(async (req, res) => {
      await deleteRule(store, String(req.params.id));
      res.json({ deleted: 1 });
    }),
  );

  router.use('/api/alerts', (err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof LedgerInputError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    next(err);
  });
  return router;
}
