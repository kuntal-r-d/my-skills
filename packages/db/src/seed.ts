import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb, closeDb } from './client.js';
import { loadEnv } from './load-env.js';
import { portfolioAccounts, tickers } from './schema.js';
import { SEED_TICKERS } from './seed-data.js';
import { ensureTicker, addToWatchlist } from './repos.js';

loadEnv();

async function main(): Promise<void> {
  const db = createDb();
  console.log('Seeding tickers...');

  for (const t of SEED_TICKERS) {
    await db
      .insert(tickers)
      .values({
        symbol: t.symbol,
        name: t.name,
        sector: t.sector,
        exchange: 'DSE',
        isActive: true,
      })
      .onConflictDoUpdate({
        target: tickers.symbol,
        set: {
          name: t.name,
          sector: t.sector,
          updatedAt: new Date(),
        },
      });
  }

  const allTickers = await db.select().from(tickers);
  console.log(`Seeded ${allTickers.length} tickers`);

  // Seed the watchlist from the durable, git-tracked source of truth (scripts/watchlist.json),
  // NOT by flooding it with every ticker. This keeps the curated watchlist reproducible across
  // seed / rebuild / snapshot-restore. Missing file → leave the watchlist untouched.
  const watchlistPath = join(dirname(fileURLToPath(import.meta.url)), '../../..', 'scripts/watchlist.json');
  try {
    const wl = JSON.parse(readFileSync(watchlistPath, 'utf8'));
    let seeded = 0;
    for (const e of wl.watchlist ?? []) {
      const symbol = String(e.ticker ?? '').toUpperCase();
      if (!symbol) continue;
      const purpose = e.purpose === 'trading' ? 'trading' : 'investment';
      const cadence = ['daily', 'weekly', 'monthly'].includes(e.cadence) ? e.cadence : null;
      const t = await ensureTicker(db, symbol);
      await addToWatchlist(db, t.id, purpose, cadence);
      seeded++;
    }
    console.log(`Seeded ${seeded} watchlist entries from scripts/watchlist.json`);
  } catch {
    console.log('No scripts/watchlist.json found — watchlist left as-is.');
  }

  const existing = await db.select().from(portfolioAccounts).limit(1);
  if (existing.length === 0) {
    await db.insert(portfolioAccounts).values({
      label: 'default',
      capitalBdt: 1_000_000,
      riskPerTradePct: 1.0,
    });
    console.log('Created default portfolio account');
  }

  await closeDb(db);
  console.log('Seed complete.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
