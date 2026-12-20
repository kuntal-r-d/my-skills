/**
 * Investment Buddy: what every money page shares for its records. Undo of
 * any action, each record's edit history, and "Recently deleted" with
 * restore. Everything is read from, and written as, finance store events;
 * nothing is logged about amounts or payees.
 */

import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  LedgerInputError,
  asAction,
  deletedOf,
  historyOf,
  isRestorable,
  restoreRecord,
  undoAction,
  type EntityKind,
  type FinanceStore,
} from '@stock-buddy/finance';
import { handle } from './investments.js';

const HISTORY_KINDS: readonly EntityKind[] = ['transaction', 'account', 'category', 'rule', 'holding', 'reviewItem'];

/** A short label for a deleted record, for the list and the confirm text. Never more than the record itself shows. */
function labelOf(entity: string, p: Record<string, unknown>): string {
  switch (entity) {
    case 'transaction':
      return [p.date, p.payee || (p.transferId ? 'Transfer' : 'Transaction')].filter(Boolean).join(' ');
    case 'rule':
      return `"${String(p.contains ?? '')}"`;
    default:
      return String(p.name ?? p.id);
  }
}

export interface RecordsRouterOptions {
  store: FinanceStore;
}

export function createRecordsRouter(options: RecordsRouterOptions): Router {
  const router = Router();
  const { store } = options;

  router.post(
    '/api/records/undo',
    handle(async (req, res) => {
      const actionId = (req.body ?? {}).actionId;
      if (typeof actionId !== 'string' || !actionId) throw new LedgerInputError('actionId is required');
      res.json(await undoAction(store, actionId));
    }),
  );

  router.get(
    '/api/records/:entity/deleted',
    handle(async (req, res) => {
      const entity = String(req.params.entity);
      if (!isRestorable(entity)) throw new LedgerInputError('that kind of record cannot be restored', 404);
      const read = await store.readAll();
      res.json({
        deleted: deletedOf<Record<string, unknown>>(read, entity, 100).map((d) => ({
          id: d.id,
          label: labelOf(entity, d.payload),
          record: d.payload,
          deletedAt: d.deletedAt,
          deviceId: d.deviceId,
          thisDevice: d.deviceId === store.deviceId(),
        })),
      });
    }),
  );

  router.get(
    '/api/records/:entity/:id/history',
    handle(async (req, res) => {
      const entity = String(req.params.entity) as EntityKind;
      if (!HISTORY_KINDS.includes(entity)) throw new LedgerInputError('no history for that kind of record', 404);
      const read = await store.readAll();
      const me = store.deviceId();
      res.json({
        history: historyOf(read, entity, String(req.params.id)).map((h) => ({ ...h, thisDevice: h.deviceId === me })),
      });
    }),
  );

  router.post(
    '/api/records/:entity/:id/restore',
    handle(async (req, res) => {
      const entity = String(req.params.entity);
      if (!isRestorable(entity)) throw new LedgerInputError('that kind of record cannot be restored', 404);
      const { result, actionId } = await asAction(store, (s) => restoreRecord(s, entity, String(req.params.id)));
      res.json({ restored: result, undo: actionId });
    }),
  );

  router.use('/api/records', (err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof LedgerInputError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    next(err);
  });
  return router;
}
