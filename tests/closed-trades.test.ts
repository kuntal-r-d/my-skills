import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  closeDb,
  closedTrades,
  createDb,
  deriveClosedTrade,
  ensureTicker,
  getClosedTrades,
  getClosedTradesSummary,
  getDefaultAccount,
  getPortfolioPositions,
  recordClosedTrade,
  removePosition,
  upsertPosition,
} from '@stock-buddy/db';

const dbUrl = process.env.DATABASE_URL;
const describeDb = dbUrl ? describe : describe.skip;

// Pure math — always runs, no DB. Values verified against the user's Trade Summary sheet.
describe('deriveClosedTrade', () => {
  it('computes the CITYBANK row exactly (P/L 20.25%, 19 days)', () => {
    const d = deriveClosedTrade(
      {
        entryDate: '2025-07-10',
        exitDate: '2025-07-29',
        entryQty: 100,
        exitQty: 100,
        avgCostWithCommission: 21.1528,
        avgSellAfterCommission: 25.4363,
      },
      463813,
    );
    expect(d.plPct).toBeCloseTo(20.25, 2);
    expect(d.holdingDays).toBe(19);
    expect(d.gainLoss).toBeCloseTo(428.35, 1);
    expect(d.totalCostValue).toBeCloseTo(2115.28, 1);
    expect(d.totalSellValue).toBeCloseTo(2543.63, 1);
    expect(d.allocationPct).toBeCloseTo(0.456, 2);
  });

  it('matches the BSC scale-out leg P/L (31.13%)', () => {
    const d = deriveClosedTrade({
      entryDate: '2025-07-17',
      exitDate: '2025-08-06',
      entryQty: 30,
      exitQty: 30,
      avgCostWithCommission: 95.0871,
      avgSellAfterCommission: 124.6875,
    });
    expect(d.plPct).toBeCloseTo(31.13, 2);
    expect(d.allocationPct).toBeNull(); // no capital supplied
  });

  it('returns null P/L and days for malformed input', () => {
    const d = deriveClosedTrade({
      entryDate: 'not-a-date',
      exitDate: '2025-08-06',
      entryQty: 0,
      exitQty: 0,
      avgCostWithCommission: 0,
      avgSellAfterCommission: 0,
    });
    expect(d.holdingDays).toBeNull();
    expect(d.plPct).toBeNull();
  });
});

describeDb('closed-trade journal (DB round-trip)', () => {
  const SYMBOL = 'ZZCLOSED';

  it('records a leg, returns it with derived columns, and aggregates a summary', async () => {
    const db = createDb(dbUrl);
    try {
      const account = await getDefaultAccount(db);
      expect(account).toBeTruthy();
      const ticker = await ensureTicker(db, SYMBOL, { sector: 'Test' });
      await db.delete(closedTrades).where(eq(closedTrades.tickerId, ticker.id));

      await recordClosedTrade(db, account!.id, ticker.id, {
        purpose: 'trading',
        tradeNo: 1,
        strategy: 'Pullback',
        entryDate: '2025-07-10',
        exitDate: '2025-07-29',
        entryQty: 100,
        exitQty: 100,
        buyPrice: 21.1,
        avgCostWithCommission: 21.1528,
        salePrice: 25.5,
        avgSellAfterCommission: 25.4363,
        marketContext: 'Above MA-10+20',
        comment: 'Closed',
      });

      const rows = await getClosedTrades(db, account!.id, { tickerId: ticker.id });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.symbol).toBe(SYMBOL);
      expect(rows[0]!.strategy).toBe('Pullback');
      expect(rows[0]!.plPct).toBeCloseTo(20.25, 2);
      expect(rows[0]!.holdingDays).toBe(19);

      const summary = await getClosedTradesSummary(db, account!.id, 'trading');
      expect(summary.count).toBeGreaterThanOrEqual(1);
      expect(summary.wins).toBeGreaterThanOrEqual(1);

      await db.delete(closedTrades).where(eq(closedTrades.tickerId, ticker.id));
    } finally {
      await closeDb(db);
    }
  });

  it('persists salable_qty on a position (previously dropped)', async () => {
    const db = createDb(dbUrl);
    try {
      const account = await getDefaultAccount(db);
      const ticker = await ensureTicker(db, SYMBOL, { sector: 'Test' });
      await removePosition(db, account!.id, ticker.id, 'investment');

      await upsertPosition(
        db,
        account!.id,
        ticker.id,
        { qty: 500, avgCost: 10, salableQty: 320, sector: 'Test' },
        'replace',
      );
      const positions = await getPortfolioPositions(db, account!.id, 'investment');
      const mine = positions.find((p) => p.symbol === SYMBOL);
      expect(mine?.position.salableQty).toBe(320);

      await removePosition(db, account!.id, ticker.id, 'investment');
    } finally {
      await closeDb(db);
    }
  });
});
