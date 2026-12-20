import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createConnectorClient } from '../connector/client.js';
import { FakeConnector, type FakeMail } from '../connector/fake-connector.js';
import { FolderBackend } from '../store/backend.js';
import { entitiesOf, stateSnapshot } from '../store/events.js';
import { FinanceStore } from '../store/store.js';
import { holdingsOf } from '../store/holdings-store.js';
import { summarizeHolding } from '../holdings.js';
import {
  addAccount,
  addCategory,
  addTransaction,
  archiveAccount,
  bulkDeleteTransactions,
  bulkUpdateTransactions,
  deleteAccount,
  deleteAccountMovingTo,
  deleteCategory,
  deleteTransaction,
  readLedger,
  updateAccount,
  updateCategory,
  updateTransaction,
} from '../ledger/ledger-store.js';
import { filterTransactions, spendingReportRange } from '../ledger/reports.js';
import { acceptItems, addRule, deleteRule, readQueue, restoreSkipped, sendBackToReview, skipItems, splitItem, updateRule, type ReviewItem } from '../alerts/review.js';
import { fetchPeriod, planPeriodFetch, syncAlerts, type SyncCursor } from '../alerts/sync.js';
import { asAction, deletedOf, historyOf, undoAction } from './actions.js';
import { restoreRecord } from './restore.js';
import { addFlow, addHolding, deleteFlow, deleteHolding, flowKeys, recordValuation, updateFlow, updateHolding } from './holdings-edit.js';

// Every account, payee, figure, message id and date in this file is invented.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), `ibud-edits-${Math.random().toString(36).slice(2)}-`));
  dirs.push(dir);
  return dir;
}

const quiet = { warn: () => {} };

function clock(start = Date.UTC(2026, 3, 30, 6, 0, 0)) {
  let t = start;
  return { now: () => t, sleep: async (ms: number) => void (t += ms), tick: (ms = 1000) => void (t += ms) };
}

function stores(now: () => number) {
  const root = tempDir();
  const make = (cache: string) => new FinanceStore({ backend: new FolderBackend(join(root, 'store'), 'dev-a'), deviceId: 'dev-a', cacheDir: join(root, cache), now, logger: quiet });
  return { store: make('.cache'), fresh: (n: number) => make(`.cache-fresh-${n}`) };
}

let freshN = 0;
/** The state read through a brand-new cache must equal the state read through the working one. */
async function expectRebuildIdentical(s: ReturnType<typeof stores>) {
  const before = stateSnapshot((await s.store.readAll()).state);
  freshN += 1;
  const rebuilt = stateSnapshot((await s.fresh(freshN).readAll()).state);
  expect(rebuilt).toEqual(before);
  s.store.clearCache();
  expect(stateSnapshot((await s.store.readAll()).state)).toEqual(before);
  return before;
}

async function snapshot(store: FinanceStore) {
  return stateSnapshot((await store.readAll()).state);
}

async function seedAccounts(store: FinanceStore) {
  const bank = await addAccount(store, { name: 'Demo Savings', institution: 'BRAC Bank', kind: 'bank', last4: '4321', openingBalance: '10,000', openingDate: '2026-01-01' });
  const wallet = await addAccount(store, { name: 'Demo Wallet', institution: 'Demo Wallet Co', kind: 'wallet', openingDate: '2026-01-01' });
  return { bank, wallet };
}

// --- AC-4b.4 ----------------------------------------------------------------

describe('AC-4b.4 add, edit, delete and restore round-trip for every record type', () => {
  it('transactions, transfers, accounts, categories, rules and holdings come back identical after a cache rebuild', async () => {
    const c = clock();
    const s = stores(c.now);
    const { store } = s;
    const { bank, wallet } = await seedAccounts(store);

    // Transaction
    const [tx] = await addTransaction(store, { type: 'expense', date: '2026-04-02', accountId: bank.id, amount: '1,23,456.78', payee: 'Demo Grocer', categoryId: 'cat-expense-food-and-groceries' });
    await updateTransaction(store, tx.id, { date: '2026-04-03', accountId: bank.id, amount: '99.50', direction: 'out', payee: 'Demo Grocer 2', categoryId: 'cat-expense-eating-out' });
    const edited = await snapshot(store);
    await deleteTransaction(store, tx.id);
    expect(deletedOf(await store.readAll(), 'transaction').map((d) => d.id)).toEqual([tx.id]);
    await restoreRecord(store, 'transaction', tx.id);
    expect(await snapshot(store)).toEqual(edited);

    // Transfer
    const legs = await addTransaction(store, { type: 'transfer', date: '2026-04-04', fromAccountId: bank.id, toAccountId: wallet.id, amount: '2,000' });
    await deleteTransaction(store, legs[1].id);
    await restoreRecord(store, 'transaction', legs[0].id);
    expect((await readLedger(store)).ledger.transactions.filter((t) => t.transferId === legs[0].transferId)).toHaveLength(2);

    // Account
    const spare = await addAccount(store, { name: 'Demo Spare', kind: 'cash', openingDate: '2026-01-01' });
    await updateAccount(store, spare.id, { name: 'Demo Spare Cash', kind: 'cash', openingBalance: '500', openingDate: '2026-02-01' });
    const accountEdited = await snapshot(store);
    await deleteAccount(store, spare.id);
    await restoreRecord(store, 'account', spare.id);
    expect(await snapshot(store)).toEqual(accountEdited);

    // Category
    const cat = await addCategory(store, { name: 'Demo pets', kind: 'expense' });
    await updateCategory(store, cat.id, { name: 'Demo pet care', kind: 'expense' });
    const catEdited = await snapshot(store);
    await deleteCategory(store, cat.id);
    await restoreRecord(store, 'category', cat.id);
    expect(await snapshot(store)).toEqual(catEdited);

    // Rule
    const rule = await addRule(store, { contains: 'demo cafe', field: 'payee', categoryId: 'cat-expense-eating-out' });
    await updateRule(store, rule.id, { contains: 'demo bistro', field: 'text', categoryId: 'cat-expense-eating-out' });
    const ruleEdited = await snapshot(store);
    await deleteRule(store, rule.id);
    await restoreRecord(store, 'rule', rule.id);
    expect(await snapshot(store)).toEqual(ruleEdited);

    // Holding, with a deposit, a payout and a valuation
    const h = await addHolding(store, { name: 'Demo Growth Fund', manager: 'Demo AMC', kind: 'sip', firstDeposit: { date: '2025-04-01', amount: '10,000' } });
    await addFlow(store, h.id, { date: '2025-10-01', kind: 'deposit', amount: '10,000' });
    await addFlow(store, h.id, { date: '2026-01-15', kind: 'dividend', amount: '300', reinvested: false });
    await recordValuation(store, h.id, { asOf: '2026-04-01', units: '2000', price: '10.80' }, '2026-04-30');
    await updateHolding(store, h.id, { name: 'Demo Growth Fund A', manager: 'Demo AMC', kind: 'sip', exitLoadPct: '1', exitLoadMonths: '1' });
    const holdingEdited = await snapshot(store);
    await deleteHolding(store, h.id);
    await restoreRecord(store, 'holding', h.id);
    expect(await snapshot(store)).toEqual(holdingEdited);

    await expectRebuildIdentical(s);
  });

  it('holdings: totals and XIRR follow every edit, and a flow is addressed by a stable key', async () => {
    const c = clock();
    const { store } = stores(c.now);
    const h = await addHolding(store, { name: 'Demo Income Fund', kind: 'lump-sum', firstDeposit: { date: '2025-01-01', amount: '1,00,000' } });
    let summary = summarizeHolding(holdingsOf(await store.readAll())[0]);
    expect(summary).toMatchObject({ status: 'unconfirmed', investedMinor: 10_000_000, xirrPct: null, gainMinor: null });
    await recordValuation(store, h.id, { asOf: '2026-01-01', value: '1,10,000' }, '2026-01-01');
    summary = summarizeHolding(holdingsOf(await store.readAll())[0]);
    expect(summary.status).toBe('confirmed');
    expect(summary.xirrPct).toBeCloseTo(10, 0);
    const key = flowKeys(holdingsOf(await store.readAll())[0].cashFlows)[0];
    await updateFlow(store, h.id, key, { amount: '50,000' });
    summary = summarizeHolding(holdingsOf(await store.readAll())[0]);
    expect(summary.investedMinor).toBe(5_000_000);
    expect(summary.gainMinor).toBe(6_000_000);
    await expect(deleteFlow(store, h.id, key)).rejects.toThrow(/changed or is gone/);
    const newKey = flowKeys(holdingsOf(await store.readAll())[0].cashFlows)[0];
    await deleteFlow(store, h.id, newKey);
    expect(holdingsOf(await store.readAll())[0].cashFlows).toHaveLength(0);
  });

  it('history lists when, which device, and old and new values; undo and restore show too', async () => {
    const c = clock();
    const { store } = stores(c.now);
    const { bank } = await seedAccounts(store);
    const [tx] = await addTransaction(store, { type: 'expense', date: '2026-04-02', accountId: bank.id, amount: '100', payee: 'Demo A' });
    c.tick();
    const { actionId } = await asAction(store, (s) => updateTransaction(s, tx.id, { date: '2026-04-02', accountId: bank.id, amount: '150', direction: 'out', payee: 'Demo B' }));
    c.tick();
    await undoAction(store, actionId);
    c.tick();
    await deleteTransaction(store, tx.id);
    c.tick();
    await restoreRecord(store, 'transaction', tx.id);
    const history = historyOf(await store.readAll(), 'transaction', tx.id);
    expect(history.map((h) => h.op)).toEqual(['add', 'edit', 'edit', 'delete', 'restore']);
    expect(history[1]).toMatchObject({ deviceId: 'dev-a', actionId, undo: false });
    expect(history[1].changes).toEqual([
      { field: 'amountMinor', from: 10000, to: 15000 },
      { field: 'payee', from: 'Demo A', to: 'Demo B' },
    ]);
    expect(history[2].undo).toBe(true);
  });
});

// --- AC-4b.5 ----------------------------------------------------------------

describe('AC-4b.5 bulk actions and one undo', () => {
  it('a bulk edit of N rows writes N events, and one undo writes N reversing events', async () => {
    const c = clock();
    const { store } = stores(c.now);
    const { bank, wallet } = await seedAccounts(store);
    const ids: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const [t] = await addTransaction(store, { type: 'expense', date: `2026-04-0${i}`, accountId: bank.id, amount: `${i}00`, payee: `Demo Shop ${i}`, categoryId: 'cat-expense-shopping' });
      ids.push(t.id);
    }
    const before = await snapshot(store);
    const count = async () => (await store.readAll()).events.length;

    const e0 = await count();
    const { result, actionId } = await asAction(store, (s) => bulkUpdateTransactions(s, ids, { categoryId: 'cat-expense-family', accountId: wallet.id, date: '2026-04-20' }));
    expect(result).toBe(4);
    expect((await count()) - e0).toBe(4);
    const e1 = await count();
    const undone = await undoAction(store, actionId);
    expect(undone.reverted).toBe(4);
    expect((await count()) - e1).toBe(4);
    expect(await snapshot(store)).toEqual(before);
    await expect(undoAction(store, actionId)).rejects.toThrow(/already undone/);

    const e2 = await count();
    const del = await asAction(store, (s) => bulkDeleteTransactions(s, ids));
    expect(del.result).toBe(4);
    expect((await count()) - e2).toBe(4);
    expect((await readLedger(store)).ledger.transactions).toHaveLength(0);
    const e3 = await count();
    await undoAction(store, del.actionId);
    expect((await count()) - e3).toBe(4);
    expect(await snapshot(store)).toEqual(before);
  });

  it('a bulk kind change flips direction and clears a category that no longer fits; all or nothing', async () => {
    const c = clock();
    const { store } = stores(c.now);
    const { bank, wallet } = await seedAccounts(store);
    const [a] = await addTransaction(store, { type: 'expense', date: '2026-04-01', accountId: bank.id, amount: '100', categoryId: 'cat-expense-shopping' });
    const legs = await addTransaction(store, { type: 'transfer', date: '2026-04-02', fromAccountId: bank.id, toAccountId: wallet.id, amount: '50' });
    await expect(bulkUpdateTransactions(store, [a.id, legs[0].id], { kind: 'income' })).rejects.toThrow(/keeps its kind/);
    expect((await readLedger(store)).ledger.transactions.find((t) => t.id === a.id)!.direction).toBe('out');
    await bulkUpdateTransactions(store, [a.id], { kind: 'income' });
    expect((await readLedger(store)).ledger.transactions.find((t) => t.id === a.id)).toMatchObject({ direction: 'in', categoryId: null });
  });

  it('undo is refused when a record changed again after the action', async () => {
    const c = clock();
    const { store } = stores(c.now);
    const { bank } = await seedAccounts(store);
    const [t] = await addTransaction(store, { type: 'expense', date: '2026-04-01', accountId: bank.id, amount: '100' });
    const { actionId } = await asAction(store, (s) => bulkUpdateTransactions(s, [t.id], { date: '2026-04-05' }));
    c.tick();
    await updateTransaction(store, t.id, { date: '2026-04-06', accountId: bank.id, amount: '100', direction: 'out' });
    await expect(undoAction(store, actionId)).rejects.toThrow(/changed again/);
  });
});

// --- AC-4b.6 ----------------------------------------------------------------

describe('AC-4b.6 a transfer moves as one', () => {
  it('editing one side changes both, deleting deletes both, restoring restores both', async () => {
    const c = clock();
    const { store } = stores(c.now);
    const { bank, wallet } = await seedAccounts(store);
    const legs = await addTransaction(store, { type: 'transfer', date: '2026-04-04', fromAccountId: bank.id, toAccountId: wallet.id, amount: '2,000', note: 'demo top-up' });
    const pair = async () => (await readLedger(store)).ledger.transactions.filter((t) => t.transferId === legs[0].transferId);

    await updateTransaction(store, legs[1].id, { date: '2026-04-05', accountId: wallet.id, amount: '2,500', note: 'demo top-up, corrected' });
    for (const t of await pair()) expect(t).toMatchObject({ date: '2026-04-05', amountMinor: 250000, note: 'demo top-up, corrected' });

    await bulkUpdateTransactions(store, [legs[0].id], { date: '2026-04-06' });
    expect((await pair()).map((t) => t.date)).toEqual(['2026-04-06', '2026-04-06']);

    await deleteTransaction(store, legs[0].id);
    expect(await pair()).toHaveLength(0);
    expect(deletedOf(await store.readAll(), 'transaction')).toHaveLength(2);
    expect(await restoreRecord(store, 'transaction', legs[1].id)).toBe(2);
    expect(await pair()).toHaveLength(2);
  });

  it('deleting an account with history moves its transactions or archives it, never silently', async () => {
    const c = clock();
    const { store } = stores(c.now);
    const { bank, wallet } = await seedAccounts(store);
    const old = await addAccount(store, { name: 'Demo Old', kind: 'bank', openingDate: '2026-01-01' });
    await addTransaction(store, { type: 'expense', date: '2026-04-01', accountId: old.id, amount: '100' });
    await addTransaction(store, { type: 'transfer', date: '2026-04-02', fromAccountId: old.id, toAccountId: wallet.id, amount: '50' });
    await expect(deleteAccount(store, old.id)).rejects.toThrow(/move them to another account or archive/);
    await expect(deleteAccountMovingTo(store, old.id, wallet.id)).rejects.toThrow(/cannot be moved onto one account/);
    expect(await deleteAccountMovingTo(store, old.id, bank.id)).toBe(2);
    const ledger = (await readLedger(store)).ledger;
    expect(ledger.accounts.some((a) => a.id === old.id)).toBe(false);
    expect(ledger.transactions.filter((t) => t.accountId === bank.id)).toHaveLength(2);

    await archiveAccount(store, wallet.id, true);
    await updateAccount(store, wallet.id, { name: 'Demo Wallet 2', kind: 'wallet', openingDate: '2026-01-01' });
    expect((await readLedger(store)).ledger.accounts.find((a) => a.id === wallet.id)).toMatchObject({ archived: true, name: 'Demo Wallet 2' });
    await archiveAccount(store, wallet.id, false);
    expect((await readLedger(store)).ledger.accounts.find((a) => a.id === wallet.id)!.archived).toBeUndefined();
  });
});

// --- Review rows both ways, split, and period fetch ----------------------------

const BRAC = 'BRAC Bank Astha <astha@bracbank.com>';
function bracDebit(id: string, date: string, amount: string): FakeMail {
  return {
    id,
    from: BRAC,
    subject: 'NPSB Transaction completed successfully',
    date,
    body: `Dear Customer,\nYour BBL A/C: ********4321 has been Debited by Tk ${amount} for Fund Transfer. Credited to A/C: *******9876.\nAvailable Balance: Tk 9,999.00\n`,
    bodyContentType: 'text/plain',
  };
}

const MAIL = (): FakeMail[] => [
  bracDebit('m-a1', '2026-03-03T04:00:00Z', '1,000.00'),
  bracDebit('m-a2', '2026-03-10T04:00:00Z', '2,000.00'),
  bracDebit('m-a3', '2026-03-17T04:00:00Z', '3,000.00'),
  bracDebit('m-a4', '2026-04-07T04:00:00Z', '4,000.00'),
  bracDebit('m-a5', '2026-04-21T04:00:00Z', '5,000.00'),
];

const ONLY_BRAC = ['brac-astha'];

function setup(mail: FakeMail[] = MAIL()) {
  const fake = new FakeConnector();
  fake.mail.push(...mail);
  const c = clock();
  const client = createConnectorClient({ token: async () => fake.token, fetch: fake.fetch, now: c.now, sleep: c.sleep, pacing: { callsPerMinute: 10_000 } });
  const s = stores(c.now);
  return { fake, c, client, store: s.store, s };
}

const items = async (store: FinanceStore) => entitiesOf<ReviewItem>((await store.readAll()).state, 'reviewItem');
const cursors = async (store: FinanceStore) => entitiesOf<SyncCursor>((await store.readAll()).state, 'syncCursor');

describe('AC-4b.7, AC-4b.8 review rows both ways, and splits', () => {
  it('sending an accepted row back leaves no transaction and one pending row; undo brings it back', async () => {
    const { store, client, c } = setup();
    await seedAccounts(store);
    await fetchPeriod({ store, client, from: '2026-03-01', to: '2026-03-31', senders: ONLY_BRAC, now: c.now, sleep: c.sleep });
    const row = (await readQueue(store)).rows.find((r) => r.item.sourceRef === 'm-a1')!;
    await acceptItems(store, [row.item.id], { [row.item.id]: { categoryId: 'cat-expense-other-expense' } });
    expect((await readLedger(store)).ledger.transactions).toHaveLength(1);
    const before = await snapshot(store);

    const { actionId } = await asAction(store, (s) => sendBackToReview(s, [row.item.id]));
    expect((await readLedger(store)).ledger.transactions.filter((t) => t.sourceRef === 'm-a1')).toHaveLength(0);
    const pending = (await readQueue(store)).rows.filter((r) => r.item.sourceRef === 'm-a1');
    expect(pending).toHaveLength(1);
    await undoAction(store, actionId);
    expect(await snapshot(store)).toEqual(before);

    // A skipped row can be restored.
    const other = (await readQueue(store)).rows.find((r) => r.item.sourceRef === 'm-a2')!;
    await skipItems(store, [other.item.id]);
    await restoreSkipped(store, [other.item.id]);
    expect((await readQueue(store)).rows.some((r) => r.item.id === other.item.id)).toBe(true);
  });

  it('a split must add up to the alert amount, else it is refused with the difference', async () => {
    const { store, client, c } = setup();
    await seedAccounts(store);
    await fetchPeriod({ store, client, from: '2026-03-01', to: '2026-03-31', senders: ONLY_BRAC, now: c.now, sleep: c.sleep });
    const row = (await readQueue(store)).rows.find((r) => r.item.sourceRef === 'm-a2')!;
    await expect(
      splitItem(store, row.item.id, [
        { amount: '1,900', categoryId: 'cat-expense-shopping' },
        { amount: '90', categoryId: 'cat-expense-fees-and-charges' },
      ]),
    ).rejects.toThrow(/add up to Tk 1,990.00 but the alert is Tk 2,000.00: Tk 10.00 still to place/);
    await expect(splitItem(store, row.item.id, [{ amount: '1,950' }, { amount: '100' }])).rejects.toThrow(/Tk 50.00 too much/);
    expect((await readLedger(store)).ledger.transactions).toHaveLength(0);

    await splitItem(store, row.item.id, [
      { amount: '1,990', categoryId: 'cat-expense-shopping' },
      { amount: '10', categoryId: 'cat-expense-fees-and-charges', payee: 'Demo bank fee' },
    ]);
    const txs = (await readLedger(store)).ledger.transactions;
    expect(txs.map((t) => t.amountMinor).sort((a, b) => a - b)).toEqual([1000, 199000]);
    expect(txs.map((t) => t.sourceRef).sort()).toEqual(['m-a2', 'm-a2#part-2']);
    expect((await items(store)).find((i) => i.id === row.item.id)).toMatchObject({ status: 'accepted' });

    // Sending a split row back removes every part.
    await sendBackToReview(store, [row.item.id]);
    expect((await readLedger(store)).ledger.transactions).toHaveLength(0);
  });
});

describe('AC-4b.1 to AC-4b.3 fetch a period', () => {
  it('plans windows and a rough time before it starts', () => {
    expect(planPeriodFetch('2026-03-01', '2026-03-31', 5, 20)).toMatchObject({ windowsPerSender: 5, windows: 25, calls: 25, seconds: 75 });
    expect(() => planPeriodFetch('2026-03-31', '2026-03-01', 1)).toThrow(/after/);
  });

  it('AC-4b.1 over a synced range queues nothing new; before the cursor it queues only unseen ids; cursors stay put', async () => {
    const { store, client, c } = setup();
    // The regular sync reads from 2026-04-01 onwards and leaves a cursor.
    await syncAlerts({ store, client, since: '2026-04-01', parsers: undefined, now: c.now, sleep: c.sleep });
    const cursorsBefore = await cursors(store);
    expect(cursorsBefore.length).toBeGreaterThan(0);
    expect((await items(store)).map((i) => i.sourceRef).sort()).toEqual(['m-a4', 'm-a5']);

    const again = await fetchPeriod({ store, client, from: '2026-04-01', to: '2026-04-29', senders: ONLY_BRAC, now: c.now, sleep: c.sleep });
    expect(again.status).toBe('done');
    expect(again.totals).toMatchObject({ queued: 0, alreadySeen: 2 });

    const earlier = await fetchPeriod({ store, client, from: '2026-03-01', to: '2026-04-29', senders: ONLY_BRAC, now: c.now, sleep: c.sleep });
    expect(earlier.totals).toMatchObject({ queued: 3, alreadySeen: 2 });
    expect((await items(store)).map((i) => i.sourceRef).sort()).toEqual(['m-a1', 'm-a2', 'm-a3', 'm-a4', 'm-a5']);
    expect(await cursors(store)).toEqual(cursorsBefore);
  });

  it('AC-4b.2 with "also bring back", a skipped row and a deleted alert transaction return to the queue exactly once', async () => {
    const { store, client, c } = setup();
    await seedAccounts(store);
    await fetchPeriod({ store, client, from: '2026-03-01', to: '2026-03-31', senders: ONLY_BRAC, now: c.now, sleep: c.sleep });
    const q = await readQueue(store);
    const id = (ref: string) => q.rows.find((r) => r.item.sourceRef === ref)!.item.id;
    await skipItems(store, [id('m-a1')]);
    await acceptItems(store, [id('m-a2')]);
    const booked = (await readLedger(store)).ledger.transactions.find((t) => t.sourceRef === 'm-a2')!;
    await deleteTransaction(store, booked.id);

    const plain = await fetchPeriod({ store, client, from: '2026-03-01', to: '2026-03-31', senders: ONLY_BRAC, now: c.now, sleep: c.sleep });
    expect(plain.totals).toMatchObject({ queued: 0, restored: 0, alreadySeen: 3 });

    const back = await fetchPeriod({ store, client, from: '2026-03-01', to: '2026-03-31', senders: ONLY_BRAC, includeSkipped: true, now: c.now, sleep: c.sleep });
    expect(back.totals).toMatchObject({ queued: 0, restored: 2, alreadySeen: 1 });
    const pendingRefs = (await readQueue(store)).rows.map((r) => r.item.sourceRef).sort();
    expect(pendingRefs).toEqual(['m-a1', 'm-a2', 'm-a3']);

    const twice = await fetchPeriod({ store, client, from: '2026-03-01', to: '2026-03-31', senders: ONLY_BRAC, includeSkipped: true, now: c.now, sleep: c.sleep });
    expect(twice.totals).toMatchObject({ queued: 0, restored: 0, alreadySeen: 3 });
  });

  it('AC-4b.3 cancel keeps the rows already queued, and a rerun adds no duplicate', async () => {
    const { store, client, c } = setup();
    let windows = 0;
    const cancelled = await fetchPeriod({
      store,
      client,
      from: '2026-03-01',
      to: '2026-04-29',
      senders: ONLY_BRAC,
      now: c.now,
      sleep: c.sleep,
      onProgress: (p) => {
        if (p.windowFrom !== p.windowTo) windows += 1;
      },
      shouldStop: () => windows >= 2,
    });
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.windows.done).toBe(2);
    const kept = (await items(store)).map((i) => i.sourceRef).sort();
    expect(kept).toEqual(['m-a1', 'm-a2']);

    const rerun = await fetchPeriod({ store, client, from: '2026-03-01', to: '2026-04-29', senders: ONLY_BRAC, now: c.now, sleep: c.sleep });
    expect(rerun.status).toBe('done');
    const all = await items(store);
    expect(all.map((i) => i.sourceRef).sort()).toEqual(['m-a1', 'm-a2', 'm-a3', 'm-a4', 'm-a5']);
    expect(new Set(all.map((i) => i.id)).size).toBe(all.length);
    expect(rerun.totals).toMatchObject({ queued: 3, alreadySeen: 2 });
  });
});

describe('every list filters by any period', () => {
  it('filters by From and To, account, category, kind and text, and reports a custom range', async () => {
    const c = clock();
    const { store } = stores(c.now);
    const { bank, wallet } = await seedAccounts(store);
    await addTransaction(store, { type: 'income', date: '2026-02-01', accountId: bank.id, amount: '50,000', categoryId: 'cat-income-salary', payee: 'Demo Employer' });
    await addTransaction(store, { type: 'expense', date: '2026-02-10', accountId: bank.id, amount: '1,000', categoryId: 'cat-expense-shopping', payee: 'Demo Shop' });
    await addTransaction(store, { type: 'expense', date: '2026-03-05', accountId: wallet.id, amount: '200', categoryId: 'cat-expense-eating-out', payee: 'Demo Cafe' });
    await addTransaction(store, { type: 'transfer', date: '2026-03-06', fromAccountId: bank.id, toAccountId: wallet.id, amount: '500' });
    const { ledger } = await readLedger(store);
    expect(filterTransactions(ledger, { from: '2026-02-05', to: '2026-03-05' }).map((t) => t.payee).sort()).toEqual(['Demo Cafe', 'Demo Shop']);
    expect(filterTransactions(ledger, { kind: 'transfer' })).toHaveLength(2);
    expect(filterTransactions(ledger, { kind: 'expense', accountId: wallet.id }).map((t) => t.payee)).toEqual(['Demo Cafe']);
    expect(filterTransactions(ledger, { q: 'demo wallet' }).length).toBe(2);
    expect(filterTransactions(ledger, { categoryId: 'cat-income-salary' })).toHaveLength(1);

    const r = spendingReportRange(ledger, '2026-02-01', '2026-03-31');
    expect(r.period).toEqual({ kind: 'custom', start: '2026-02-01', end: '2026-03-31' });
    expect(r.previous).toEqual({ kind: 'custom', start: '2025-12-04', end: '2026-01-31' });
    expect(r.totals).toMatchObject({ incomeMinor: 5_000_000, expenseMinor: 120_000, transferOutMinor: 50_000 });
    expect(r.series.unit).toBe('day');
    expect(spendingReportRange(ledger, '2025-06-01', '2026-03-31').series.unit).toBe('month');
  });
});
