import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { holdingsFromSeed, saveHoldings } from '@stock-buddy/finance';
import { createInvestmentsRouter } from '../packages/dashboard/src/investments.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = join(repoRoot, 'packages/dashboard/public');

/** Synthetic holdings in the seed layout; every value is invented. */
function syntheticSeed() {
  return {
    holdings: [
      {
        id: 'demo-sip',
        fund: 'Demo Balanced Fund',
        manager: 'Demo Asset Management',
        kind: 'sip',
        deposits: [
          { date: '2024-01-10', amountBdt: 1000 },
          { date: '2024-07-10', amountBdt: 1000 },
        ],
        position: { asOf: '2025-01-10', units: 200, nav: 11, valueBdt: 2200, cashBalanceBdt: 0 },
      },
      {
        id: 'demo-lump',
        fund: 'Demo Income Fund',
        manager: 'Demo AMC',
        kind: 'lump-sum',
        purchases: [{ date: '2026-09-14', amountBdt: 5000, priceBdt: null, units: null, status: 'unconfirmed' }],
        exitLoad: '1% within one month of purchase',
      },
    ],
  };
}

async function withServer<T>(dataDir: string, fn: (base: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use(createInvestmentsRouter({ dataDir, publicDir, today: () => '2027-01-05' }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? listFiles(path) : [path];
  });
}

describe('Investment Buddy display name', () => {
  it('leaves no user-facing "Stock Buddy" in the dashboard pages and scripts', () => {
    const files = listFiles(publicDir).filter((f) => /\.(html|js|css|json)$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.filter((f) => /stock buddy/i.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
    expect(readFileSync(join(publicDir, 'index.html'), 'utf8')).toContain('<h1>Investment Buddy</h1>');
    expect(readFileSync(join(publicDir, 'index.html'), 'utf8')).toContain('href="/investments"');
  });

  it('keeps every package name and the MCP server name unchanged', () => {
    const names = readdirSync(join(repoRoot, 'packages'))
      .filter((d) => d !== 'finance')
      .map((d) => JSON.parse(readFileSync(join(repoRoot, 'packages', d, 'package.json'), 'utf8')).name)
      .sort();
    expect(names).toEqual([
      '@stock-buddy/agents',
      '@stock-buddy/core',
      '@stock-buddy/dashboard',
      '@stock-buddy/data-adapter',
      '@stock-buddy/data-mcp-server',
      '@stock-buddy/db',
      '@stock-buddy/ingest',
      '@stock-buddy/mcp-server',
      '@stock-buddy/prediction',
      '@stock-buddy/scraper',
      '@stock-buddy/skills',
      '@stock-buddy/ui',
    ]);
    const root = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
    expect(root.name).toBe('@stock-buddy/mcp-server');
    expect(root.bin).toEqual({ 'stock-buddy-mcp': './bin/stock-buddy-mcp.js' });
  });
});

describe('/investments', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  function tempDataDir(): string {
    const dir = mkdtempSync(join(tmpdir(), `ibud-dash-${Math.random().toString(36).slice(2)}-`));
    dirs.push(dir);
    return dir;
  }

  it('serves the page', async () => {
    await withServer(tempDataDir(), async (base) => {
      const res = await fetch(`${base}/investments`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('<title>Investments - Investment Buddy</title>');
      expect(html).not.toMatch(/stock buddy/i);
    });
  });

  it('returns an empty list with an empty finance folder', async () => {
    await withServer(tempDataDir(), async (base) => {
      const body = await (await fetch(`${base}/api/investments`)).json();
      expect(body.holdings).toEqual([]);
      expect(body.totals.xirrPct).toBeNull();
    });
  });

  it('shows an unconfirmed purchase until units and price are saved, then values it at the saved price', async () => {
    const dir = tempDataDir();
    saveHoldings(dir, holdingsFromSeed(syntheticSeed()));
    await withServer(dir, async (base) => {
      const before = await (await fetch(`${base}/api/investments`)).json();
      const lumpBefore = before.holdings.find((h: { id: string }) => h.id === 'demo-lump');
      expect(lumpBefore.status).toBe('unconfirmed');
      expect(lumpBefore.xirrPct).toBeNull();
      expect(lumpBefore.gainPct).toBeNull();
      expect(lumpBefore.exitLoadFreeFrom).toBe('2026-10-14');
      expect(lumpBefore.invested.display).toBe('Tk 5,000.00');

      const res = await fetch(`${base}/api/investments/demo-lump/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ units: '400', price: '13.10' }),
      });
      expect(res.status).toBe(200);

      const after = await (await fetch(`${base}/api/investments`)).json();
      const lump = after.holdings.find((h: { id: string }) => h.id === 'demo-lump');
      expect(lump.status).toBe('confirmed');
      expect(lump.valueSource).toBe('manual');
      expect(lump.value.minor).toBe(400 * 1310);
      expect(lump.value.display).toBe('Tk 5,240.00');
      expect(lump.valueAsOf).toBe('2027-01-05');
      expect(after.totals.unconfirmedCount).toBe(0);
    });
  });

  it('refuses bad confirmation input and an unknown holding', async () => {
    const dir = tempDataDir();
    saveHoldings(dir, holdingsFromSeed(syntheticSeed()));
    await withServer(dir, async (base) => {
      const post = (id: string, body: unknown) =>
        fetch(`${base}/api/investments/${id}/confirm`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      expect((await post('demo-lump', { units: '0', price: '10' })).status).toBe(400);
      expect((await post('demo-lump', { units: '10', price: 'ten' })).status).toBe(400);
      expect((await post('demo-lump', { units: '10', price: '10', asOf: '5 Jan' })).status).toBe(400);
      expect((await post('nope', { units: '10', price: '10' })).status).toBe(404);
      const body = await (await fetch(`${base}/api/investments`)).json();
      expect(body.holdings.find((h: { id: string }) => h.id === 'demo-lump').status).toBe('unconfirmed');
    });
  });

  it('renders a dash, never 0%, for a missing rate on the page', () => {
    const js = readFileSync(join(publicDir, 'investments.js'), 'utf8');
    expect(js).toMatch(/function pctText\(v\) \{\s*if \(v == null\) return DASH;/);
    expect(js).toMatch(/var DASH = '-';/);
  });
});

describe('finance data stays out of git and away from the market database', () => {
  it('ignores the local finance folder', () => {
    expect(() =>
      execFileSync('git', ['check-ignore', '-q', '.finance-data/holdings.json'], { cwd: repoRoot }),
    ).not.toThrow();
  });

  it('new finance and investments code never references the market database', () => {
    const files = [
      ...listFiles(join(repoRoot, 'packages/finance/src')),
      ...listFiles(join(repoRoot, 'packages/finance/scripts')),
      join(repoRoot, 'packages/dashboard/src/investments.ts'),
    ];
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      expect(text, f).not.toMatch(/stockbuddy\.sqlite|@stock-buddy\/db|better-sqlite3|drizzle/);
    }
  });
});

describe('seed-holdings script', () => {
  it('writes holdings from a seed path to the given folder and prints no amount', () => {
    const dir = mkdtempSync(join(tmpdir(), `ibud-seed-${Math.random().toString(36).slice(2)}-`));
    try {
      const seedPath = join(dir, 'seed.json');
      writeFileSync(seedPath, JSON.stringify(syntheticSeed()));
      const dataDir = join(dir, 'data');
      const out = execFileSync(
        process.execPath,
        [join(repoRoot, 'packages/finance/scripts/seed-holdings.mjs'), seedPath, '--data-dir', dataDir],
        { encoding: 'utf8' },
      );
      expect(out).toMatch(/wrote 2 holdings \(1 unconfirmed\)/);
      expect(out).not.toMatch(/5000|1000|2200/);
      const saved = JSON.parse(readFileSync(join(dataDir, 'holdings.json'), 'utf8'));
      expect(saved.holdings.map((h: { id: string }) => h.id)).toEqual(['demo-sip', 'demo-lump']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 1 without a seed path', () => {
    let status = 0;
    try {
      execFileSync(process.execPath, [join(repoRoot, 'packages/finance/scripts/seed-holdings.mjs')], { stdio: 'pipe' });
    } catch (err) {
      status = (err as { status: number }).status;
    }
    expect(status).toBe(1);
  });
});
