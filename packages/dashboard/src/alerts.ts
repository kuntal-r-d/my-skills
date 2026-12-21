/**
 * Investment Buddy review screen: "Sync from Gmail" and the queue of rows the
 * bank alerts gave, which Kuntal edits, accepts or skips. Nothing reaches the
 * ledger until he accepts it. The sync reads Gmail through connector-mcp's
 * search_mail only; this module logs counts, never a body, amount or payee.
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import { join } from 'node:path';
import {
  EARLIEST_FETCH_FROM,
  INSTITUTION_LABELS,
  LedgerInputError,
  SENDER_PARSERS,
  TRANSACTION_FILTER_KINDS,
  acceptItems,
  addRule,
  asAction,
  decidedItems,
  fetchPeriod,
  linkToExisting,
  planPeriodFetch,
  restoreSkipped,
  sendBackToReview,
  splitItem,
  updateRule,
  type PeriodFetchReport,
  createAccountForItem,
  deleteRule,
  editItems,
  entitiesOf,
  lastAlertSync,
  mapAccount,
  queueOf,
  skipItems,
  syncAlerts,
  type AlertSettings,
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
  /** Injectable for tests: the period fetch. */
  fetch?: typeof fetchPeriod;
  /** The pacing the time estimate uses (calls a minute); finance.config.json's, else 20. */
  callsPerMinute?: number;
  /** The queue's settings (the pension funding account), read from finance.config.json at each request. */
  settings?: () => AlertSettings;
  /** Saves a change to those settings in finance.config.json. */
  saveSettings?: (change: AlertSettings) => void;
}

interface JobState {
  running: boolean;
  /** What is running or ran last: the forward sync or a period fetch. */
  kind: 'sync' | 'period' | null;
  startedAt: string | null;
  progress: SyncProgress | null;
  last: SyncReport | PeriodFetchReport | null;
  /** The period being fetched, with its plan. */
  period: { from: string; to: string; senders: string[]; includeSkipped: boolean; windows: number; seconds: number } | null;
  cancelRequested: boolean;
  windowsDone: number;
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
      ? { id: r.duplicateOf.id, date: r.duplicateOf.date, payee: r.duplicateOf.payee, amount: money(r.duplicateOf.amountMinor), linkable: r.duplicateOf.source === 'manual' && !r.duplicateOf.sourceRef }
      : null,
    pairedWith: r.pairedWith,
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

function isDate(v: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
}

interface RowFilter {
  from: string | null;
  to: string | null;
  account: string | null;
  category: string | null;
  kind: string | null;
  q: string | null;
}

function q(req: Request, name: string): string | null {
  const v = req.query[name];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/** The review list filters: From and To, account, category, kind and text, like every money list. */
function filterOf(req: Request): RowFilter {
  const f = { from: q(req, 'from'), to: q(req, 'to'), account: q(req, 'account'), category: q(req, 'category'), kind: q(req, 'kind'), q: q(req, 'q') };
  if ((f.from && !isDate(f.from)) || (f.to && !isDate(f.to))) throw new LedgerInputError('from and to must be dates, YYYY-MM-DD');
  if (f.kind && !(TRANSACTION_FILTER_KINDS as readonly string[]).includes(f.kind)) throw new LedgerInputError(`kind must be one of ${TRANSACTION_FILTER_KINDS.join(', ')}`);
  return f;
}

type CatMap = Map<string, { kind: string; name: string }>;

function kindOf(item: ReviewItem, categoryId: string | null, cats: CatMap): string {
  const c = categoryId ? cats.get(categoryId) : undefined;
  if (c?.kind === 'transfer' || item.kind === 'transfer') return 'transfer';
  return item.direction === 'in' ? 'income' : 'expense';
}

function itemMatches(item: ReviewItem, f: RowFilter, cats: CatMap, accountId: string | null = item.accountId, categoryId: string | null = item.categoryId, accountName = ''): boolean {
  if (f.from && (!item.date || item.date < f.from)) return false;
  if (f.to && (!item.date || item.date > f.to)) return false;
  if (f.account && accountId !== f.account) return false;
  if (f.category && (f.category === 'uncategorised' ? categoryId : categoryId !== f.category)) return false;
  if (f.kind && kindOf(item, categoryId, cats) !== f.kind) return false;
  if (f.q) {
    const hay = [item.payee, item.note, item.parsed?.description ?? '', INSTITUTION_LABELS[item.institution], accountName, categoryId ? (cats.get(categoryId)?.name ?? '') : '']
      .join(' ')
      .toLowerCase();
    if (!hay.includes(f.q.toLowerCase())) return false;
  }
  return true;
}

function rowMatches(r: QueueRow, f: RowFilter, accountNames: Map<string, string>, cats: CatMap): boolean {
  return itemMatches(r.item, f, cats, r.accountId, r.categoryId, r.accountId ? (accountNames.get(r.accountId) ?? '') : '');
}

function presentDecided(i: ReviewItem, accountNames: Map<string, string>) {
  return {
    id: i.id,
    status: i.status,
    institutionLabel: INSTITUTION_LABELS[i.institution],
    accountTail: i.parsed?.accountTail ?? null,
    date: i.date,
    payee: i.payee,
    description: i.parsed?.description ?? '',
    direction: i.direction,
    amount: i.amountMinor === null ? null : money(i.amountMinor),
    accountName: i.accountId ? (accountNames.get(i.accountId) ?? null) : null,
    decidedAt: i.decidedAt,
    transactionCount: i.transactionIds.length,
  };
}

export function createAlertsRouter(options: AlertsRouterOptions): Router {
  const router = Router();
  const { store, client } = options;
  const run = options.sync ?? syncAlerts;
  const runPeriod = options.fetch ?? fetchPeriod;
  const callsPerMinute = options.callsPerMinute ?? 20;
  const settings = (): AlertSettings => options.settings?.() ?? {};
  const job: JobState = { running: false, kind: null, startedAt: null, progress: null, last: null, period: null, cancelRequested: false, windowsDone: 0 };

  router.get('/review', (_req: Request, res: Response) => {
    res.sendFile(join(options.publicDir, 'review.html'));
  });

  const jobPayload = () => ({
    running: job.running,
    kind: job.kind,
    startedAt: job.startedAt,
    progress: presentProgress(job.progress),
    last: job.last,
    period: job.period ? { ...job.period, windowsDone: job.windowsDone } : null,
    cancelRequested: job.cancelRequested,
  });

  router.get(
    '/api/alerts',
    handle(async (req, res) => {
      const read = await store.readAll();
      const current = settings();
      const queue = queueOf(read, current);
      const accountNames = new Map(queue.view.ledger.accounts.map((a) => [a.id, a.name]));
      const f = filterOf(req);
      const cats = new Map(queue.view.ledger.categories.map((c) => [c.id, c]));
      const rows = queue.rows.filter((r) => rowMatches(r, f, accountNames, cats));
      const decided = (status: 'accepted' | 'skipped') =>
        decidedItems(read, status, 200)
          .filter((i) => itemMatches(i, f, cats))
          .map((i) => presentDecided(i, accountNames));
      res.json({
        rows: rows.map((r) => presentRow(r, accountNames)),
        warnings: queue.warnings.map(presentWarning),
        counts: queue.counts,
        shown: rows.length,
        filter: f,
        accepted: decided('accepted'),
        skipped: decided('skipped'),
        rules: queue.rules,
        accounts: queue.view.ledger.accounts.map((a) => ({ id: a.id, name: a.name, institution: a.institution, kind: a.kind, last4: a.last4, archived: a.archived === true })),
        categories: queue.view.ledger.categories.map((c) => ({ id: c.id, name: c.name, kind: c.kind, parentId: c.parentId })),
        senders: SENDER_PARSERS.map((p) => ({ id: p.id, label: p.label, institution: p.institution })),
        settings: { pensionFundingAccountId: current.pensionFundingAccountId ?? null },
        cursors: entitiesOf<SyncCursor>(read.state, 'syncCursor').map((c) => ({ senderId: c.senderId, syncedThrough: c.syncedThrough, updatedAt: c.updatedAt })),
        earliestFrom: EARLIEST_FETCH_FROM,
        callsPerMinute,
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
        res.status(409).json({ error: 'a Gmail read is already running', ...jobPayload() });
        return;
      }
      const since = typeof body(req).since === 'string' && body(req).since !== '' ? String(body(req).since) : undefined;
      if (since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new LedgerInputError('since must be YYYY-MM-DD');
      job.running = true;
      job.kind = 'sync';
      job.period = null;
      job.cancelRequested = false;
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

  const periodBody = (req: Request) => {
    const b = body(req);
    const from = typeof b.from === 'string' ? b.from : '';
    const to = typeof b.to === 'string' ? b.to : '';
    if (!isDate(from) || !isDate(to)) throw new LedgerInputError('from and to must be dates, YYYY-MM-DD');
    if (from > to) throw new LedgerInputError('from must not be after to');
    const senders = b.senders === undefined || b.senders === null ? [] : b.senders;
    if (!Array.isArray(senders) || senders.some((x) => typeof x !== 'string' || !SENDER_PARSERS.some((p) => p.id === x))) {
      throw new LedgerInputError('senders must be a list of sender ids');
    }
    return { from, to, senders: senders as string[], includeSkipped: b.includeSkipped === true };
  };

  router.post(
    '/api/alerts/fetch/plan',
    handle(async (req, res) => {
      const p = periodBody(req);
      res.json(planPeriodFetch(p.from, p.to, p.senders.length || SENDER_PARSERS.length, callsPerMinute));
    }),
  );

  router.post(
    '/api/alerts/fetch',
    handle(async (req, res) => {
      if (job.running) {
        res.status(409).json({ error: 'a Gmail read is already running', ...jobPayload() });
        return;
      }
      const p = periodBody(req);
      const plan = planPeriodFetch(p.from, p.to, p.senders.length || SENDER_PARSERS.length, callsPerMinute);
      job.running = true;
      job.kind = 'period';
      job.startedAt = new Date().toISOString();
      job.progress = null;
      job.cancelRequested = false;
      job.windowsDone = 0;
      job.period = { ...p, windows: plan.windows, seconds: plan.seconds };
      runPeriod({
        store,
        client,
        from: p.from,
        to: p.to,
        senders: p.senders,
        includeSkipped: p.includeSkipped,
        accountId: options.accountId ?? null,
        shouldStop: () => job.cancelRequested,
        onProgress: (prog) => {
          job.progress = prog;
          if (typeof prog.windowsDone === 'number') job.windowsDone = prog.windowsDone;
          if (typeof prog.windowsTotal === 'number' && job.period) job.period.windows = prog.windowsTotal;
        },
      })
        .then((report) => {
          job.last = report;
          job.windowsDone = report.windows.done;
          const t = report.totals;
          console.log(
            `Investment Buddy: Gmail period fetch ${report.status} in ${report.seconds}s: ${t.messages} messages, ${t.queued} rows queued, ${t.alreadySeen} already had, ${t.restored} brought back`,
          );
        })
        .catch((err: unknown) => {
          job.last = null;
          console.warn(`Investment Buddy: Gmail period fetch stopped: ${err instanceof Error ? err.message : 'unknown error'}`);
        })
        .finally(() => {
          job.running = false;
        });
      res.status(202).json(jobPayload());
    }),
  );

  router.post('/api/alerts/cancel', (_req: Request, res: Response) => {
    if (job.running && job.kind === 'period') job.cancelRequested = true;
    res.json(jobPayload());
  });

  router.post(
    '/api/alerts/send-back',
    handle(async (req, res) => {
      const { result, actionId } = await asAction(store, (s) => sendBackToReview(s, ids(body(req).ids)));
      res.json({ ...result, undo: actionId });
    }),
  );

  router.post(
    '/api/alerts/restore',
    handle(async (req, res) => {
      const { result, actionId } = await asAction(store, (s) => restoreSkipped(s, ids(body(req).ids)));
      res.json({ restored: result, undo: actionId });
    }),
  );

  router.post(
    '/api/alerts/:id/split',
    handle(async (req, res) => {
      const b = body(req);
      if (!Array.isArray(b.parts)) throw new LedgerInputError('parts must be a list');
      const edit = b.edit && typeof b.edit === 'object' && !Array.isArray(b.edit) ? (b.edit as ItemEdit) : {};
      const { result, actionId } = await asAction(store, (s) => splitItem(s, String(req.params.id), b.parts as never[], edit, undefined, settings()));
      res.json({ ...result, undo: actionId });
    }),
  );

  router.put(
    '/api/alerts/rules/:id',
    handle(async (req, res) => {
      const { result, actionId } = await asAction(store, (s) => updateRule(s, String(req.params.id), body(req)));
      res.json({ ...result, undo: actionId });
    }),
  );

  router.post(
    '/api/alerts/accept',
    handle(async (req, res) => {
      const { result, actionId } = await asAction(store, (s) => acceptItems(s, ids(body(req).ids), edits(body(req).edits), undefined, settings()));
      res.json({ ...result, undo: actionId });
    }),
  );

  router.post(
    '/api/alerts/skip',
    handle(async (req, res) => {
      const { result, actionId } = await asAction(store, (s) => skipItems(s, ids(body(req).ids)));
      res.json({ ...result, undo: actionId });
    }),
  );

  router.post(
    '/api/alerts/edit',
    handle(async (req, res) => {
      const { result, actionId } = await asAction(store, (s) => editItems(s, edits(body(req).edits), settings()));
      res.json({ edited: result, undo: actionId });
    }),
  );

  router.post(
    '/api/alerts/:id/map',
    handle(async (req, res) => {
      const accountId = body(req).accountId;
      if (typeof accountId !== 'string' || !accountId) throw new LedgerInputError('accountId is required');
      const id = String(req.params.id);
      const { result, actionId } = await asAction(store, (s) => mapAccount(s, id, accountId, settings()));
      // A pension receipt has no account number to remember: the choice becomes the pension funding account.
      const item = entitiesOf<ReviewItem>((await store.readAll()).state, 'reviewItem').find((i) => i.id === id);
      const remembered = item?.institution === 'upension' && options.saveSettings !== undefined;
      if (remembered) options.saveSettings!({ pensionFundingAccountId: accountId });
      res.json({ mapped: result, undo: actionId, pensionFundingAccountId: remembered ? accountId : undefined });
    }),
  );

  router.post(
    '/api/alerts/:id/account',
    handle(async (req, res) => {
      res.status(201).json({ id: await createAccountForItem(store, String(req.params.id), body(req), settings()) });
    }),
  );

  router.post(
    '/api/alerts/:id/link',
    handle(async (req, res) => {
      const transactionId = body(req).transactionId;
      if (typeof transactionId !== 'string' || !transactionId) throw new LedgerInputError('transactionId is required');
      const { result, actionId } = await asAction(store, (s) => linkToExisting(s, String(req.params.id), transactionId, undefined, settings()));
      res.json({ ...result, undo: actionId });
    }),
  );

  router.post(
    '/api/alerts/settings',
    handle(async (req, res) => {
      if (!options.saveSettings) throw new LedgerInputError('settings cannot be changed here', 409);
      const value = body(req).pensionFundingAccountId;
      if (value !== null && (typeof value !== 'string' || !value)) throw new LedgerInputError('pensionFundingAccountId must be an account id or null');
      if (value !== null) {
        const accounts = queueOf(await store.readAll(), settings()).view.ledger.accounts;
        if (!accounts.some((a) => a.id === value)) throw new LedgerInputError('account does not exist');
      }
      options.saveSettings({ pensionFundingAccountId: value as string | null });
      res.json({ pensionFundingAccountId: value });
    }),
  );

  router.post(
    '/api/alerts/rules',
    handle(async (req, res) => {
      const { result, actionId } = await asAction(store, (s) => addRule(s, body(req)));
      res.status(201).json({ ...result, undo: actionId });
    }),
  );

  router.delete(
    '/api/alerts/rules/:id',
    handle(async (req, res) => {
      const { actionId } = await asAction(store, (s) => deleteRule(s, String(req.params.id)));
      res.json({ deleted: 1, undo: actionId });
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
