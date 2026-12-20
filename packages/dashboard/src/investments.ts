/**
 * Investment Buddy holdings: the /investments page and its JSON API.
 *
 * Reads and writes only the finance store (segment files in Google Drive
 * through connector-mcp, or a local folder); it never touches the market
 * database.
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import { join, resolve } from 'node:path';
import {
  CASH_FLOW_KINDS,
  HOLDING_KINDS,
  LedgerInputError,
  accountBalances,
  addFlow,
  addHolding,
  asAction,
  deleteFlow,
  deleteHolding,
  flowKeys,
  recordValuation,
  updateFlow,
  updateHolding,
  type CashFlow,
  type Holding,
  confirmHolding,
  formatMoney,
  holdingsOf,
  importLegacyHoldings,
  ledgerOf,
  minorToDecimal,
  netWorthOf,
  openFinanceStore,
  parseMoney,
  putHoldings,
  summarizeHoldings,
  type FinanceStore,
  type HoldingSummary,
  type Minor,
  type OpenedStore,
  type SyncStatus,
} from '@stock-buddy/finance';

export interface InvestmentsOptions {
  /** The finance store holdings are read from and written to. */
  store: FinanceStore;
  /** Directory of the static page files. */
  publicDir: string;
  /** Today's date in Asia/Dhaka, YYYY-MM-DD; injectable for tests. */
  today?: () => string;
}

/** Environment variable naming a round 1 holdings.json to import once. */
export const IMPORT_HOLDINGS_ENV = 'IBUD_IMPORT_HOLDINGS';

export interface DashboardStoreOptions {
  /** Refresh from Drive now and every 5 minutes (default true). */
  autoRefresh?: boolean;
}

/**
 * The dashboard's store and its connector client, from finance.config.json under `home`. The store is
 * local-first: every page answers from the local cache, writes go through the outbox, and Drive is
 * refreshed in the background (at start, every 5 minutes, shortly after a write, and on request).
 * When a round 1 holdings file is named (IBUD_IMPORT_HOLDINGS, else importHoldingsFrom in the
 * config) it is imported once, in the background. Logs counts, never amounts.
 */
export function openDashboardStore(home: string, env: NodeJS.ProcessEnv = process.env, options: DashboardStoreOptions = {}): OpenedStore {
  const opened = openFinanceStore({ home, env, localFirst: true });
  const { store, config } = opened;
  if (options.autoRefresh !== false) store.startAutoRefresh();
  const legacy = env[IMPORT_HOLDINGS_ENV]?.trim() || config.importHoldingsFrom;
  if (legacy) {
    importLegacyHoldings(store, resolve(home, legacy))
      .then((r) =>
        console.log(
          r.alreadyDone
            ? 'Investment Buddy: round 1 holdings were already imported'
            : `Investment Buddy: imported ${r.imported} round 1 holdings (${r.skipped} already in the store)`,
        ),
      )
      .catch((err: unknown) =>
        console.warn(`Investment Buddy: round 1 holdings not imported: ${err instanceof Error ? err.message : String(err)}`),
      );
  }
  return opened;
}

/** Calendar date in Asia/Dhaka. */
export function dhakaToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Dhaka',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function money(minor: Minor | null): { minor: Minor | null; decimal: string | null; display: string | null } {
  if (minor === null) return { minor: null, decimal: null, display: null };
  return { minor, decimal: minorToDecimal(minor), display: formatMoney(minor) };
}

function round(value: number | null, places: number): number | null {
  if (value === null) return null;
  const f = 10 ** places;
  return Math.round(value * f) / f;
}

function present(s: HoldingSummary, keys: Map<CashFlow, string> = new Map()) {
  return {
    id: s.id,
    name: s.name,
    manager: s.manager,
    kind: s.kind,
    status: s.status,
    invested: money(s.investedMinor),
    value: money(s.valueMinor),
    cash: money(s.cashMinor),
    valueSource: s.valueSource,
    valueAsOf: s.valueAsOf,
    gain: money(s.gainMinor),
    gainPct: round(s.gainPct, 2),
    xirrPct: round(s.xirrPct, 2),
    units: s.units,
    price: money(s.priceMinor),
    exitLoad: s.exitLoad,
    exitLoadFreeFrom: s.exitLoadFreeFrom,
    indicative: s.indicative
      ? { units: s.indicative.units, price: money(s.indicative.priceMinor), note: s.indicative.note }
      : null,
    cashFlows: s.cashFlows.map((f) => ({
      key: keys.get(f) ?? null,
      date: f.date,
      kind: f.kind,
      reinvested: f.reinvested ?? false,
      amount: money(f.amountMinor),
    })),
  };
}

export function presentSync(sync: SyncStatus) {
  return {
    backend: sync.backend,
    deviceId: sync.deviceId,
    waiting: sync.outbox,
    offline: sync.offline,
    lastError: sync.lastError,
    lastSyncAt: sync.lastSyncAt,
    localFirst: sync.localFirst,
    refreshing: sync.refreshing,
    /** When the page's data last came up to date with the store (local-first stores). */
    syncedAt: sync.lastRefreshAt,
    lastFullRefreshAt: sync.lastFullRefreshAt,
    dataVersion: sync.dataVersion,
    remoteVersion: sync.remoteVersion,
  };
}

export async function investmentsPayload(store: FinanceStore, today: string = dhakaToday()) {
  const read = await store.readAll();
  const stored: Holding[] = holdingsOf(read);
  const { holdings, totals } = summarizeHoldings(stored);
  // A cash flow's key is built from the stored order; the summary sorts the same flow objects by date.
  const keys = new Map<CashFlow, string>();
  for (const h of stored) flowKeys(h.cashFlows).forEach((k, i) => keys.set(h.cashFlows[i], k));
  const balances = accountBalances(ledgerOf(read).ledger, today);
  const worth = netWorthOf(
    balances,
    { valueMinor: totals.valueMinor, count: holdings.length, unconfirmedCount: totals.unconfirmedCount },
    today,
  );
  return {
    netWorth: {
      asOf: worth.asOf,
      accounts: money(worth.accountsMinor),
      holdings: money(worth.holdingsMinor),
      total: money(worth.totalMinor),
      accountCount: worth.accountCount,
      holdingCount: worth.holdingCount,
      unconfirmedHoldings: worth.unconfirmedHoldings,
    },
    holdings: holdings.map((h) => present(h, keys)),
    options: { holdingKinds: HOLDING_KINDS, cashFlowKinds: CASH_FLOW_KINDS },
    totals: {
      invested: money(totals.investedMinor),
      value: money(totals.valueMinor),
      gain: money(totals.gainMinor),
      gainPct: round(totals.gainPct, 2),
      xirrPct: round(totals.xirrPct, 2),
      unconfirmedCount: totals.unconfirmedCount,
    },
    sync: { ...presentSync(read.sync), skippedLines: read.warnings.length },
  };
}

function badRequest(res: Response, message: string): void {
  res.status(400).json({ error: message });
}

export type AsyncHandler = (req: Request, res: Response) => Promise<void>;

export function handle(fn: AsyncHandler) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
  };
}

export function createInvestmentsRouter(options: InvestmentsOptions): Router {
  const router = Router();
  const store = options.store;
  const today = options.today ?? (() => dhakaToday());

  router.get('/investments', (_req: Request, res: Response) => {
    res.sendFile(join(options.publicDir, 'investments.html'));
  });

  router.get(
    '/api/investments',
    handle(async (_req, res) => {
      res.json(await investmentsPayload(store, today()));
    }),
  );

  router.post(
    '/api/investments/:id/confirm',
    handle(async (req, res) => {
      const body = (req.body ?? {}) as { units?: unknown; price?: unknown; asOf?: unknown };
      const units = typeof body.units === 'string' ? Number(body.units.replace(/,/g, '')) : Number(body.units);
      if (!Number.isFinite(units) || units <= 0) return badRequest(res, 'units must be a positive number');
      let priceMinor: Minor;
      try {
        priceMinor = parseMoney(String(body.price ?? ''));
      } catch {
        return badRequest(res, 'price must be an amount in BDT, for example 12.50');
      }
      if (priceMinor <= 0) return badRequest(res, 'price must be more than zero');
      const asOf = body.asOf === undefined || body.asOf === '' ? today() : String(body.asOf);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return badRequest(res, 'asOf must be YYYY-MM-DD');

      const holding = holdingsOf(await store.readAll()).find((h) => h.id === req.params.id);
      if (!holding) {
        res.status(404).json({ error: `no holding with id ${req.params.id}` });
        return;
      }
      const { actionId } = await asAction(store, (s) => putHoldings(s, [confirmHolding(holding, { units, priceMinor, asOf })]));
      res.json({ ...(await investmentsPayload(store, today())), undo: actionId });
    }),
  );

  // Add, edit and delete holdings and their cash flows and valuations. Each
  // answer is the whole payload plus an undo id for the action.
  const reply = async (res: Response, actionId: string, status = 200) => {
    res.status(status).json({ ...(await investmentsPayload(store, today())), undo: actionId });
  };
  const bodyOf = (req: Request) => (req.body ?? {}) as Record<string, unknown>;

  router.post(
    '/api/investments',
    handle(async (req, res) => {
      const b = bodyOf(req);
      const first = b.firstDeposit && typeof b.firstDeposit === 'object' ? (b.firstDeposit as Record<string, unknown>) : null;
      const { result, actionId } = await asAction(store, (s) => addHolding(s, { ...b, firstDeposit: first }));
      res.status(201).json({ id: result.id, ...(await investmentsPayload(store, today())), undo: actionId });
    }),
  );

  router.put(
    '/api/investments/:id',
    handle(async (req, res) => {
      const { actionId } = await asAction(store, (s) => updateHolding(s, String(req.params.id), bodyOf(req)));
      await reply(res, actionId);
    }),
  );

  router.delete(
    '/api/investments/:id',
    handle(async (req, res) => {
      const { actionId } = await asAction(store, (s) => deleteHolding(s, String(req.params.id)));
      await reply(res, actionId);
    }),
  );

  router.post(
    '/api/investments/:id/flows',
    handle(async (req, res) => {
      const { actionId } = await asAction(store, (s) => addFlow(s, String(req.params.id), bodyOf(req)));
      await reply(res, actionId, 201);
    }),
  );

  router.put(
    '/api/investments/:id/flows',
    handle(async (req, res) => {
      const { key, ...input } = bodyOf(req);
      if (typeof key !== 'string') throw new LedgerInputError('key is required');
      const { actionId } = await asAction(store, (s) => updateFlow(s, String(req.params.id), key, input));
      await reply(res, actionId);
    }),
  );

  router.delete(
    '/api/investments/:id/flows',
    handle(async (req, res) => {
      const key = typeof req.query.key === 'string' ? req.query.key : '';
      if (!key) throw new LedgerInputError('key is required');
      const { actionId } = await asAction(store, (s) => deleteFlow(s, String(req.params.id), key));
      await reply(res, actionId);
    }),
  );

  router.post(
    '/api/investments/:id/valuation',
    handle(async (req, res) => {
      const { actionId } = await asAction(store, (s) => recordValuation(s, String(req.params.id), bodyOf(req), today()));
      await reply(res, actionId);
    }),
  );

  router.get('/api/finance/sync', (_req: Request, res: Response) => {
    res.json(presentSync(store.syncStatus()));
  });

  router.post(
    '/api/finance/sync',
    handle(async (_req, res) => {
      if (store.isLocalFirst()) {
        // Never wait for Drive: start (or join) the background refresh, which uploads the outbox first.
        void store.refresh();
        res.status(202).json({ uploaded: null, ...presentSync(store.syncStatus()) });
        return;
      }
      const { uploaded } = await store.flushOutbox();
      res.json({ uploaded, ...presentSync(store.syncStatus()) });
    }),
  );

  router.post(
    '/api/finance/refresh',
    handle(async (req, res) => {
      const full = (req.body ?? {}).full === true;
      if (!store.isLocalFirst()) {
        res.status(409).json({ error: 'this store reads the backend on every request; there is nothing to refresh' });
        return;
      }
      void store.refresh({ full });
      res.status(202).json(presentSync(store.syncStatus()));
    }),
  );

  router.use('/api/investments', (err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof LedgerInputError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    next(err);
  });
  return router;
}
