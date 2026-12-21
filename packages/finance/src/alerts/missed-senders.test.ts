import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createConnectorClient } from '../connector/client.js';
import { FakeConnector, type FakeMail } from '../connector/fake-connector.js';
import { FolderBackend } from '../store/backend.js';
import { FinanceStore } from '../store/store.js';
import { addAccount, addTransaction, readLedger } from '../ledger/ledger-store.js';
import { TRANSFER_CATEGORY_ID } from '../ledger/model.js';
import { amountOf, bodyLines, latinDigits } from './text.js';
import { genericSkip } from './skip.js';
import { parseAlert, SENDER_PARSERS } from './senders/index.js';
import { acceptItems, CASH_CATEGORY, linkToExisting, mapAccount, readQueue, sendBackToReview, skipItems } from './review.js';
import { alertSettingsOf, migrateAlertSettings, setAlertSettings } from './settings.js';
import { loadOrCreateConfig, openFinanceStore, updateConfig } from '../store/local.js';
import { fetchPeriod, syncAlerts } from './sync.js';
import { isSkip, type AlertMessage, type AlertRow, type ParseOutcome } from './types.js';

// Every name, number, amount and date in this file is invented. The layouts
// follow the masked structure measured for round 4c; no real mail was copied.

const MARKER = 'UNPARSED-BODY-TEXT-4C';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `ibud-4c-${tag}-${Math.random().toString(36).slice(2)}-`));
  dirs.push(dir);
  return dir;
}

const quiet = { warn: () => {} };

function folderStore(now: () => number = () => Date.now()) {
  const root = tempDir('store');
  return new FinanceStore({ backend: new FolderBackend(join(root, 'store'), 'dev-a'), deviceId: 'dev-a', cacheDir: join(root, '.cache'), now, logger: quiet });
}

function msg(id: string, from: string, subject: string, date: string, body: string, html = true): AlertMessage & FakeMail {
  return { id, from, subject, date, body, bodyContentType: html ? 'text/html' : 'text/plain' };
}

function rows(result: ReturnType<typeof parseAlert>): AlertRow[] {
  if (isSkip(result)) throw new Error(`skipped: ${result.skip}`);
  return result.transactions;
}

/** Latin digits to Bengali ones, to write fixtures the way the receipts print them. */
function bn(text: string): string {
  return text.replace(/\d/g, (d) => String.fromCharCode(0x09e6 + Number(d)));
}

// --- Synthetic mail, one builder per layout -----------------------------------

const UPENSION = 'National Pension Authority <noreply@upension.gov.bd>';
const RECEIPT_SUBJECT = 'সর্বজনীন পেনশনের টাকা গৃহীত হয়েছে';

const receipt = (id: string, date: string, amount = bn('4500')) =>
  msg(
    id,
    UPENSION,
    RECEIPT_SUBJECT,
    date,
    `<html><body><p>জনাব ডেমো ব্যক্তি,</p><p>সর্বজনীন পেনশনে আপনার জমাকৃত ${amount} টাকা গৃহীত হয়েছে।</p><p>শুভেচ্ছান্তে,<br>জাতীয় পেনশন কর্তৃপক্ষ</p><p>${bn('16000')} ${MARKER}</p></body></html>`,
  );

const BRAC_CARD = 'BRAC Bank <noreply@bracbank.com>';
const bracCard = (id: string, emailDate: string, when: string, place = 'DEMO ROAD ATM DHAKA BD', amount = '12,000.00') =>
  msg(
    id,
    BRAC_CARD,
    'Transaction Alert for your BRAC Bank Debit Card',
    emailDate,
    `<p>Dear Customer,</p><p>TK ${amount} withdrawn from A/C123456**4321 on ${when} from ${place}. Balance TK 1,11,111.11. Call 00000 for details. ${MARKER}</p><p>Sincerely,</p><p>BRAC Bank PLC</p>`,
  );

const BRAC = 'BRAC Bank Astha <astha@bracbank.com>';
const bracMobile = (id: string, date: string) =>
  msg(
    id,
    BRAC,
    'Mobile Biller Transaction completed successfully',
    date,
    `<p>Dear Customer,</p><p>Your BBL A/C: 1**4321 has been debited by BDT 499.00 Bill Payment for Mob No: 01700000000</p><p>Your BBL A/C balance is BDT 1,234.00. ${MARKER}</p>`,
  );

const SCB_IB = 'Standard Chartered Online Banking <ibanking.bangladesh@sc.com>';
const SCB_ALERTS = 'Standard Chartered <SMSBanking.BD@sc.com>';
const scbPayment = (id: string, date: string, amount = '25000.00', currency = 'BDT') =>
  msg(
    id,
    SCB_IB,
    'Credit Card Payment Confirmation',
    date,
    `<p>Dear MR DEMO PERSON (Rel. No: 000000000)</p><p>Your request for a Credit Card Payment has been processed successfully. The details of your transaction request are as follows:</p><table>${[
      ['Payment Currency', currency],
      ['Debit Account Number', 'XXXXXXX9012'],
      ['Card Number', 'XXXXXXXXXXXX5678'],
      ['Debit Account Currency', currency],
      ['Pay Ref', 'Standard Chartered Credit Card Payment'],
      ['Debit Amount', amount],
      ['Exchange Rate', '1.0'],
      ['Reference No', '000000000000000'],
      ['Card Holder Name', 'DEMO PERSON'],
      ['Transaction Amount', amount],
    ]
      .map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`)
      .join('')}</table><p>${MARKER}</p>`,
  );
const scbDebit = (id: string, date: string, day: string, amount = '25000.00') =>
  msg(
    id,
    SCB_ALERTS,
    'Standard Chartered Transaction Alert',
    date,
    `<table><tr><td>Alerts CASA</td></tr><tr><td>Dear Client,</td></tr><tr><td>BDT ${amount} was debited from Acc. ending xxxxxxx9012 on ${day}. Available balance is now BDT 10.00. ${MARKER}</td></tr></table>`,
  );

const MTB = 'MTB Neo <adc.admin@mutualtrustbank.com>';
const mtbOtp = (id: string, date: string) =>
  msg(id, MTB, 'MTB Neo Verification PIN/OTP', date, `Your OTP for Pension Scheme Payment of BDT 4,500.00 from 123*****456 is 123456. ${MARKER}`, false);

function clock(start = Date.UTC(2026, 2, 31, 6, 0, 0)) {
  let t = start;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

function setup(mail: FakeMail[], start?: number) {
  const fake = new FakeConnector();
  fake.mail.push(...mail);
  const c = clock(start);
  const client = createConnectorClient({ token: async () => fake.token, fetch: fake.fetch, now: c.now, sleep: c.sleep, pacing: { callsPerMinute: 10_000 } });
  const store = folderStore(c.now);
  const sync = () => syncAlerts({ store, client, since: '2026-03-01', now: c.now, sleep: c.sleep });
  return { fake, c, client, store, sync };
}

// -----------------------------------------------------------------------------

describe('Bengali digits', () => {
  it('maps Bengali digits to Latin ones and leaves the rest alone', () => {
    expect(latinDigits('০১২৩৪৫৬৭৮৯')).toBe('0123456789');
    expect(latinDigits('টাকা ১,২৩,৪৫৬.৭৮ Tk')).toBe('টাকা 1,23,456.78 Tk');
  });

  it('reads amounts in Bengali, Latin and mixed digits with lakh commas and decimals', () => {
    expect(amountOf('১,২৩,৪৫৬.৭৮')).toBe(12345678);
    expect(amountOf('১,23,৪৫6.78 টাকা')).toBe(12345678);
    expect(amountOf(bn('4500'))).toBe(450000);
    expect(amountOf('BDT. ২,০০০.৫')).toBe(200050);
  });

  it('turns Bengali digits into Latin ones in body lines, for every parser', () => {
    expect(bodyLines(`<p>${bn('12-03-26 @ 09:45 PM')}</p>`)).toEqual(['12-03-26 @ 09:45 PM']);
  });

  it('skips Bengali one-time code subjects on the subject alone', () => {
    expect(genericSkip('সর্বজনীন পেনশন স্কিমের পোর্টালে লগইন ওটিপি')).not.toBeNull();
    expect(genericSkip(RECEIPT_SUBJECT)).toBeNull();
  });
});

describe('AC-4c.1 Universal Pension receipts', () => {
  it('parse to the amount in poisha and the Asia/Dhaka date and time of the email', () => {
    // 19:30 UTC is 01:30 the next day in Dhaka.
    const [row] = rows(parseAlert(receipt('m-up-1', '2026-03-09T19:30:00Z', bn('12,345.50'))));
    expect(row).toMatchObject({
      sourceRef: 'm-up-1',
      institution: 'upension',
      amountMinor: 1234550,
      date: '2026-03-10',
      time: '01:30',
      direction: 'out',
      kind: 'transfer',
      payee: 'Universal Pension',
      accountTail: null,
    });
  });

  it('reads a receipt written with Latin digits too', () => {
    const [row] = rows(parseAlert(receipt('m-up-2', '2026-03-09T04:00:00Z', '4500')));
    expect(row.amountMinor).toBe(450000);
  });

  it('skips the installment reminder, the overdue notice and the login code on the subject', () => {
    for (const subject of ['সর্বজনীন পেনশনের কিস্তি জমাদান প্রসঙ্গে', 'সর্বজনীন পেনশনের কিস্তি জমাদানের তারিখ অতিবাহিত হয়েছে', 'সর্বজনীন পেনশন স্কিমের পোর্টালে লগইন ওটিপি ']) {
      expect(isSkip(parseAlert(msg('m-up-s', UPENSION, subject, '2026-03-09T04:00:00Z', MARKER)))).toBe(true);
    }
  });

  it('a mail from the sender with no receipt sentence is a warning, never a guess', () => {
    const result = parseAlert(msg('m-up-x', UPENSION, 'সর্বজনীন পেনশন', '2026-03-09T04:00:00Z', '<p>নতুন বিজ্ঞপ্তি</p>')) as ParseOutcome;
    expect(result.transactions).toEqual([]);
    expect(result.warnings[0]).toContain('Gmail message m-up-x');
  });
});

describe('AC-4c.5 the three round 4 leftovers', () => {
  it('BRAC debit card: an ATM withdrawal is an expense on the account, date order settled by the email date', () => {
    const [row] = rows(parseAlert(bracCard('m-bc-1', '2026-03-12T15:12:00Z', '12-03-26 @ 09:10 PM')));
    expect(row).toMatchObject({
      institution: 'brac',
      accountTail: '4321',
      accountType: 'bank',
      date: '2026-03-12',
      time: '21:10',
      amountMinor: 1200000,
      direction: 'out',
      kind: 'expense',
      channel: 'cash',
      payee: 'Cash withdrawal',
    });
    // Day before month, or month before day: whichever is the email's day.
    expect(rows(parseAlert(bracCard('m-bc-2', '2026-03-05T04:00:00Z', '03-05-26 @ 10:00 AM')))[0].date).toBe('2026-03-05');
  });

  it('BRAC debit card: another terminal is a card purchase at that merchant; an unsettled date is a warning', () => {
    const [row] = rows(parseAlert(bracCard('m-bc-3', '2026-03-12T06:00:00Z', '12-03-26 @ 11:59 AM', 'DEMO BOOKS 0123456789 DHAKA BD', '1,500.00')));
    expect(row).toMatchObject({ kind: 'expense', channel: 'card', payee: 'DEMO BOOKS 0123456789 DHAKA', amountMinor: 150000 });
    const late = parseAlert(bracCard('m-bc-4', '2026-06-20T06:00:00Z', '12-03-26 @ 11:59 AM')) as ParseOutcome;
    expect(late.transactions).toEqual([]);
    expect(late.warnings[0]).toContain('Gmail message m-bc-4');
  });

  it('Standard Chartered card payment: a transfer from the account to the card', () => {
    const [row] = rows(parseAlert(scbPayment('m-sp-1', '2026-03-12T16:44:00Z')));
    expect(row).toMatchObject({
      institution: 'scb',
      accountTail: '9012',
      accountType: 'bank',
      counterpartTail: '5678',
      date: '2026-03-12',
      time: '22:44',
      amountMinor: 2500000,
      direction: 'out',
      kind: 'transfer',
      payee: 'Standard Chartered card',
    });
    const usd = parseAlert(scbPayment('m-sp-2', '2026-03-12T16:44:00Z', '100.00', 'USD')) as ParseOutcome;
    expect(usd.transactions).toEqual([]);
    expect(usd.warnings[0]).toMatch(/currency other than BDT/);
  });

  it('BRAC mobile bill: an expense, with no phone number kept', () => {
    const [row] = rows(parseAlert(bracMobile('m-bm-1', '2026-03-12T06:04:00Z')));
    expect(row).toMatchObject({ institution: 'brac', accountTail: '4321', amountMinor: 49900, direction: 'out', kind: 'expense', payee: 'Mobile bill', counterpartTail: null });
    expect(JSON.stringify(row)).not.toContain('01700000000');
  });
});

describe('AC-4c.4 MTB one-time code mails stay skipped', () => {
  it('the pension payment code is skipped on its subject before any parser reads its body', async () => {
    expect(isSkip(parseAlert(mtbOtp('m-otp-1', '2026-03-09T03:58:00Z')))).toBe(true);
    const { store, sync } = setup([mtbOtp('m-otp-2', '2026-03-09T03:58:00Z'), receipt('m-up-3', '2026-03-09T04:00:00Z')]);
    const spies = SENDER_PARSERS.map((p) => vi.spyOn(p, 'parse'));
    try {
      const report = await sync();
      expect(report.perSender.mtb).toMatchObject({ messages: 1, skippedSecurity: 1, queued: 0 });
      expect(report.perSender.upension).toMatchObject({ messages: 1, queued: 1 });
      const parsed = spies.flatMap((s) => s.mock.calls.map(([m]) => m.id));
      expect(parsed).not.toContain('m-otp-2');
      expect(parsed).toContain('m-up-3');
      expect(JSON.stringify((await store.readAll()).events)).not.toContain(MARKER);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });
});

async function mtbAccount(store: FinanceStore) {
  return addAccount(store, { name: 'Demo MTB savings', institution: 'Mutual Trust Bank', kind: 'bank', last4: '', openingBalance: '0', openingDate: '2026-01-01' });
}

describe('AC-4c.2 a receipt is a transfer from the funding account', () => {
  it('with the funding account set, it queues one transfer and accepting books it into the Universal Pension account', async () => {
    const { store, sync } = setup([receipt('m-up-4', '2026-03-09T04:00:00Z')]);
    const mtb = await mtbAccount(store);
    await sync();
    await setAlertSettings(store, { pensionFundingAccountId: mtb.id });
    const q = await readQueue(store);
    expect(q.rows).toHaveLength(1);
    const [row] = q.rows;
    expect(row.match).toEqual({ accountId: mtb.id, reason: 'setting' });
    expect(row.categoryId).toBe(TRANSFER_CATEGORY_ID);
    expect(row.item.kind).toBe('transfer');

    const result = await acceptItems(store, [row.item.id], {});
    expect(result).toMatchObject({ accepted: 1, transactions: 2 });
    const { ledger } = await readLedger(store);
    const pension = ledger.accounts.find((a) => a.name === 'Universal Pension')!;
    expect(pension).toMatchObject({ kind: 'investment' });
    const legs = ledger.transactions;
    expect(legs.map((t) => [t.accountId, t.direction, t.amountMinor, t.categoryId])).toEqual(
      expect.arrayContaining([
        [mtb.id, 'out', 450000, TRANSFER_CATEGORY_ID],
        [pension.id, 'in', 450000, TRANSFER_CATEGORY_ID],
      ]),
    );
    expect(new Set(legs.map((t) => t.transferId)).size).toBe(1);
    expect(legs.every((t) => t.categoryId === TRANSFER_CATEGORY_ID)).toBe(true);
  });

  it('a second receipt goes to the same Universal Pension account, which is made once', async () => {
    const { store, sync } = setup([receipt('m-up-5', '2026-03-09T04:00:00Z'), receipt('m-up-6', '2026-03-20T04:00:00Z')]);
    const mtb = await mtbAccount(store);
    await sync();
    await setAlertSettings(store, { pensionFundingAccountId: mtb.id });
    const ids = (await readQueue(store)).rows.map((r) => r.item.id);
    await acceptItems(store, [ids[0]], {});
    await acceptItems(store, [ids[1]], {});
    const { ledger } = await readLedger(store);
    expect(ledger.accounts.filter((a) => a.name === 'Universal Pension')).toHaveLength(1);
    expect(ledger.transactions).toHaveLength(4);
  });

  it('with the funding account unset, it queues one row asking for the account, and never guesses or books an expense', async () => {
    const { store, sync } = setup([receipt('m-up-7', '2026-03-09T04:00:00Z')]);
    const mtb = await mtbAccount(store);
    // An account whose name looks right is still not a guess.
    await addAccount(store, { name: 'Demo pension MTB', institution: 'Mutual Trust Bank', kind: 'bank', last4: '', openingBalance: '0', openingDate: '2026-01-01' });
    await sync();
    const q = await readQueue(store);
    expect(q.rows).toHaveLength(1);
    const [row] = q.rows;
    expect(row.match).toEqual({ accountId: null, reason: 'no-funding' });
    expect(row.accountId).toBeNull();
    expect(row.categoryId).toBe(TRANSFER_CATEGORY_ID);
    await expect(acceptItems(store, [row.item.id])).rejects.toThrow(/choose or create the account/);
    expect((await readLedger(store)).ledger.transactions).toHaveLength(0);

    // Mapping the row settles it.
    await mapAccount(store, row.item.id, mtb.id);
    const [mapped] = (await readQueue(store)).rows;
    expect(mapped.accountId).toBe(mtb.id);
    // ... and saves the shared funding account, so later receipts need no choice.
    expect(alertSettingsOf(await store.readAll())).toEqual({ pensionFundingAccountId: mtb.id });
  });
});

describe('AC-4c.3 a receipt already entered by hand', () => {
  async function withManualRow() {
    const { store, sync, c, client } = setup([receipt('m-up-8', '2026-03-09T04:00:00Z'), receipt('m-up-9', '2026-03-20T04:00:00Z')]);
    const mtb = await mtbAccount(store);
    // As entered by hand: a one-leg transfer out of the funding account to an untracked pension, tagged.
    const [manual] = await addTransaction(store, {
      type: 'transfer',
      date: '2026-03-09',
      fromAccountId: mtb.id,
      toAccountId: '',
      amount: '4,500',
      payee: 'Universal Pension',
      tags: ['pension'],
    } as never);
    await sync();
    return { store, sync, mtb, manual, c, client };
  }

  it('is flagged as a likely duplicate, with or without the funding account set', async () => {
    const { store, mtb, manual } = await withManualRow();
    for (const funding of [null, mtb.id]) {
      await setAlertSettings(store, { pensionFundingAccountId: funding });
      const rowsNow = (await readQueue(store)).rows;
      expect(rowsNow.find((r) => r.item.sourceRef === 'm-up-8')!.duplicateOf?.id).toBe(manual.id);
      expect(rowsNow.find((r) => r.item.sourceRef === 'm-up-9')!.duplicateOf).toBeNull();
    }
  });

  it('"link to existing" leaves exactly one transaction carrying the Gmail message id, and a rerun queues nothing', async () => {
    const { store, sync, mtb, manual, c, client } = await withManualRow();
    await setAlertSettings(store, { pensionFundingAccountId: mtb.id });
    const row = (await readQueue(store)).rows.find((r) => r.item.sourceRef === 'm-up-8')!;
    await linkToExisting(store, row.item.id, row.duplicateOf!.id);

    const { ledger } = await readLedger(store);
    expect(ledger.transactions).toHaveLength(1);
    expect(ledger.transactions[0]).toMatchObject({ id: manual.id, source: 'manual', sourceRef: 'm-up-8', amountMinor: 450000 });
    const q = await readQueue(store);
    expect(q.rows.map((r) => r.item.sourceRef)).toEqual(['m-up-9']);
    expect(q.counts.accepted).toBe(1);

    // The forward sync from scratch and a period fetch both see it as booked.
    const again = await sync();
    expect(again.totals.queued).toBe(0);
    const period = await fetchPeriod({ store, client, from: '2026-03-01', to: '2026-03-25', now: c.now, sleep: c.sleep, includeSkipped: true });
    expect(period.totals).toMatchObject({ queued: 0, restored: 0 });
    expect((await readLedger(store)).ledger.transactions).toHaveLength(1);
    // A linked transaction is not offered again.
    expect((await readQueue(store)).rows[0].duplicateOf).toBeNull();
  });

  it('sending a linked row back to review unlinks the hand-entered transaction and never deletes it', async () => {
    const { store, mtb, manual } = await withManualRow();
    await setAlertSettings(store, { pensionFundingAccountId: mtb.id });
    const row = (await readQueue(store)).rows.find((r) => r.item.sourceRef === 'm-up-8')!;
    await linkToExisting(store, row.item.id, manual.id);
    await sendBackToReview(store, [row.item.id]);
    const { ledger } = await readLedger(store);
    expect(ledger.transactions).toHaveLength(1);
    expect(ledger.transactions[0]).toMatchObject({ id: manual.id, sourceRef: null });
    expect((await readQueue(store)).rows.find((r) => r.item.sourceRef === 'm-up-8')!.duplicateOf?.id).toBe(manual.id);
  });

  it('refuses to link to a transaction of another amount, or to one booked from an alert', async () => {
    const { store, mtb } = await withManualRow();
    await setAlertSettings(store, { pensionFundingAccountId: mtb.id });
    const [other] = await addTransaction(store, { type: 'transfer', date: '2026-03-20', fromAccountId: mtb.id, toAccountId: '', amount: '100', payee: 'Universal Pension' } as never);
    const q = await readQueue(store);
    const second = q.rows.find((r) => r.item.sourceRef === 'm-up-9')!;
    await expect(linkToExisting(store, second.item.id, other.id)).rejects.toThrow(/amounts differ/);
    const first = q.rows.find((r) => r.item.sourceRef === 'm-up-8')!;
    await skipItems(store, [first.item.id]);
    await acceptItems(store, [second.item.id], {});
    const booked = (await readLedger(store)).ledger.transactions.find((t) => t.source === 'alert')!;
    await expect(linkToExisting(store, first.item.id, booked.id)).rejects.toThrow(/no pending review item|entered by hand/);
  });
});

describe('AC-4c.8 a card payment reported twice by Standard Chartered becomes one row', () => {
  const pending = async (store: FinanceStore) => (await readQueue(store)).rows;

  it('a matching debit alert and confirmation queue one transfer row carrying both message ids; accepting books one transaction; a rerun queues nothing', async () => {
    const { store, sync, client, c } = setup([scbDebit('m-sd-1', '2026-03-12T16:45:00Z', '12-Mar-26'), scbPayment('m-sp-3', '2026-03-12T16:44:00Z')]);
    const report = await sync();
    expect(report.totals).toMatchObject({ queued: 1, merged: 1 });
    const rowsNow = await pending(store);
    expect(rowsNow).toHaveLength(1);
    const [row] = rowsNow;
    expect(row.item).toMatchObject({ sourceRef: 'm-sd-1', otherRefs: ['m-sp-3'], kind: 'transfer', payee: 'Standard Chartered card' });
    expect(row.item.parsed).toMatchObject({ kind: 'transfer', counterpartTail: '5678', description: 'Credit card payment' });
    expect(row.categoryId).toBe(TRANSFER_CATEGORY_ID);
    expect(row.pairedWith).toBeNull();

    const sc = await addAccount(store, { name: 'Demo SC account', institution: 'Standard Chartered', kind: 'bank', last4: '9012', openingBalance: '0', openingDate: '2026-01-01' });
    expect(await acceptItems(store, [row.item.id])).toMatchObject({ accepted: 1, transactions: 1 });
    const txs = (await readLedger(store)).ledger.transactions;
    expect(txs).toHaveLength(1);
    expect(txs[0]).toMatchObject({ accountId: sc.id, sourceRef: 'm-sd-1', categoryId: TRANSFER_CATEGORY_ID, amountMinor: 2500000 });

    expect((await sync()).totals.queued).toBe(0);
    const again = await fetchPeriod({ store, client, from: '2026-03-01', to: '2026-03-25', now: c.now, sleep: c.sleep, includeSkipped: true });
    expect(again.totals).toMatchObject({ queued: 0, merged: 0, alreadySeen: 2 });
    expect(await pending(store)).toHaveLength(0);
  });

  it('merges whichever arrives first: a queued confirmation is replaced by the debit alert row', async () => {
    const { store, client, c } = setup([scbDebit('m-sd-3', '2026-03-12T16:45:00Z', '12-Mar-26'), scbPayment('m-sp-5', '2026-03-12T16:44:00Z')]);
    const run = (sender: string) => fetchPeriod({ store, client, from: '2026-03-01', to: '2026-03-20', senders: [sender], now: c.now, sleep: c.sleep });
    expect((await run('scb-card-payment')).totals.queued).toBe(1);
    expect((await run('scb')).totals).toMatchObject({ queued: 0, merged: 1 });
    const rowsNow = await pending(store);
    expect(rowsNow.map((r) => [r.item.sourceRef, r.item.otherRefs])).toEqual([['m-sd-3', ['m-sp-5']]]);
    expect((await run('scb-card-payment')).totals).toMatchObject({ queued: 0, alreadySeen: 1 });
  });

  it('an already accepted debit alert is left as booked; the later confirmation counts as already have', async () => {
    const { store, client, c } = setup([scbDebit('m-sd-4', '2026-03-12T16:45:00Z', '12-Mar-26'), scbPayment('m-sp-6', '2026-03-12T16:44:00Z')]);
    await addAccount(store, { name: 'Demo SC account', institution: 'Standard Chartered', kind: 'bank', last4: '9012', openingBalance: '0', openingDate: '2026-01-01' });
    const run = (sender: string) => fetchPeriod({ store, client, from: '2026-03-01', to: '2026-03-20', senders: [sender], now: c.now, sleep: c.sleep });
    await run('scb');
    const [debit] = await pending(store);
    await acceptItems(store, [debit.item.id], { [debit.item.id]: { categoryId: 'cat-expense-other-expense' } });
    const before = (await readLedger(store)).ledger.transactions;
    expect((await run('scb-card-payment')).totals).toMatchObject({ queued: 0, merged: 0, alreadySeen: 1 });
    expect((await readLedger(store)).ledger.transactions).toEqual(before);
    expect(await pending(store)).toHaveLength(0);
    expect((await run('scb-card-payment')).totals).toMatchObject({ queued: 0, alreadySeen: 1 });
  });

  it('a pair a day apart is not merged but stays paired', async () => {
    const { store, sync } = setup([scbDebit('m-sd-5', '2026-03-13T04:00:00Z', '13-Mar-26'), scbPayment('m-sp-7', '2026-03-12T16:44:00Z')]);
    await sync();
    const rowsNow = await pending(store);
    expect(rowsNow).toHaveLength(2);
    expect(rowsNow.every((r) => r.pairedWith !== null)).toBe(true);
  });

  it('two debit alerts that both fit one confirmation are ambiguous: nothing is merged, the rows stay paired', async () => {
    const { store, sync } = setup([
      scbDebit('m-sd-6', '2026-03-12T10:00:00Z', '12-Mar-26'),
      scbDebit('m-sd-7', '2026-03-12T16:45:00Z', '12-Mar-26'),
      scbPayment('m-sp-8', '2026-03-12T16:44:00Z'),
    ]);
    const report = await sync();
    expect(report.totals).toMatchObject({ queued: 3, merged: 0 });
    const rowsNow = await pending(store);
    expect(rowsNow.find((r) => r.item.sourceRef === 'm-sp-8')!.pairedWith).not.toBeNull();
    expect(rowsNow.every((r) => !r.item.otherRefs?.length)).toBe(true);
  });

  it('does not merge different amounts', async () => {
    const { store, sync } = setup([scbPayment('m-sp-4', '2026-03-12T16:44:00Z'), scbDebit('m-sd-2', '2026-03-12T16:45:00Z', '12-Mar-26', '24999.00')]);
    await sync();
    const q = await readQueue(store);
    expect(q.rows).toHaveLength(2);
    expect(q.rows.every((r) => r.pairedWith === null)).toBe(true);
    expect(q.rows.find((r) => r.item.sourceRef === 'm-sd-2')!.categoryId).not.toBe(TRANSFER_CATEGORY_ID);
  });
});

describe('AC-4c.7 cash withdrawals are suggested the Cash category', () => {
  async function withAtm(mail: FakeMail[]) {
    const { store, sync } = setup(mail);
    await addAccount(store, { name: 'Demo BRAC savings', institution: 'BRAC Bank', kind: 'bank', last4: '4321', openingBalance: '0', openingDate: '2026-01-01' });
    await sync();
    return store;
  }
  const cashEvents = async (store: FinanceStore) => (await store.readAll()).events.filter((e) => e.entity === 'category' && e.payload.id === CASH_CATEGORY.id).length;

  it('suggests Cash, makes it on the first accept, and reuses it on the next', async () => {
    const store = await withAtm([
      bracCard('m-bc-10', '2026-03-12T15:12:00Z', '12-03-26 @ 09:10 PM'),
      bracCard('m-bc-11', '2026-03-14T15:12:00Z', '14-03-26 @ 09:10 PM'),
      bracCard('m-bc-12', '2026-03-15T06:00:00Z', '15-03-26 @ 11:59 AM', 'DEMO BOOKS DHAKA BD', '1,500.00'),
    ]);
    const q = await readQueue(store);
    expect(q.cash).toEqual({ categoryId: CASH_CATEGORY.id, create: true });
    const bySource = new Map(q.rows.map((r) => [r.item.sourceRef, r]));
    expect(bySource.get('m-bc-10')!.suggestion).toMatchObject({ categoryId: CASH_CATEGORY.id, because: 'cash' });
    expect(bySource.get('m-bc-12')!.categoryId).toBeNull();

    await acceptItems(store, [bySource.get('m-bc-10')!.item.id]);
    expect(await cashEvents(store)).toBe(1);
    const { ledger } = await readLedger(store);
    expect(ledger.categories.find((c) => c.id === CASH_CATEGORY.id)).toMatchObject({ name: 'Cash', kind: 'expense' });
    expect(ledger.transactions[0]).toMatchObject({ categoryId: CASH_CATEGORY.id, amountMinor: 1200000 });

    const next = (await readQueue(store)).rows.find((r) => r.item.sourceRef === 'm-bc-11')!;
    expect(next.categoryId).toBe(CASH_CATEGORY.id);
    await acceptItems(store, [next.item.id]);
    expect(await cashEvents(store)).toBe(1);
  });

  it('accepting two withdrawals at once makes the category once', async () => {
    const store = await withAtm([bracCard('m-bc-13', '2026-03-12T15:12:00Z', '12-03-26 @ 09:10 PM'), bracCard('m-bc-14', '2026-03-14T15:12:00Z', '14-03-26 @ 09:10 PM')]);
    await acceptItems(store, (await readQueue(store)).rows.map((r) => r.item.id));
    expect(await cashEvents(store)).toBe(1);
    expect((await readLedger(store)).ledger.transactions.every((t) => t.categoryId === CASH_CATEGORY.id)).toBe(true);
  });

  it('a deleted or renamed Cash category is never recreated, and the suggestion is left empty', async () => {
    for (const change of ['delete', 'rename'] as const) {
      const store = await withAtm([bracCard('m-bc-15', '2026-03-12T15:12:00Z', '12-03-26 @ 09:10 PM'), bracCard('m-bc-16', '2026-03-14T15:12:00Z', '14-03-26 @ 09:10 PM')]);
      const first = (await readQueue(store)).rows.find((r) => r.item.sourceRef === 'm-bc-15')!;
      await acceptItems(store, [first.item.id]);
      if (change === 'delete') await store.append([{ entity: 'category', op: 'delete', payload: { id: CASH_CATEGORY.id } }]);
      else await store.append([{ entity: 'category', op: 'put', payload: { ...CASH_CATEGORY, name: 'Petty money' } }]);
      const q = await readQueue(store);
      expect(q.cash).toEqual({ categoryId: null, create: false });
      const second = q.rows.find((r) => r.item.sourceRef === 'm-bc-16')!;
      expect(second.categoryId).toBeNull();
      await acceptItems(store, [second.item.id], { [second.item.id]: { categoryId: 'cat-expense-other-expense' } });
      expect(await cashEvents(store)).toBe(2);
    }
  });
});

describe('AC-4c.9 the pension funding account is shared across devices', () => {
  it('a value set on device A is read on device B', async () => {
    const root = tempDir('shared');
    const device = (id: string) => new FinanceStore({ backend: new FolderBackend(join(root, 'store'), id), deviceId: id, cacheDir: join(root, `.cache-${id}`), logger: quiet });
    const a = device('dev-aaaaaaaaaaaa');
    const b = device('dev-bbbbbbbbbbbb');
    expect(alertSettingsOf(await b.readAll())).toEqual({ pensionFundingAccountId: null });
    await setAlertSettings(a, { pensionFundingAccountId: 'acc-demo-1' });
    expect(alertSettingsOf(await b.readAll())).toEqual({ pensionFundingAccountId: 'acc-demo-1' });
    await setAlertSettings(b, { pensionFundingAccountId: null });
    expect(alertSettingsOf(await a.readAll())).toEqual({ pensionFundingAccountId: null });
  });

  it('a value only in finance.config.json is moved into the store once, then removed from the file', async () => {
    const home = tempDir('home');
    const { store } = openFinanceStore({ home, defaults: { backend: 'folder' }, logger: quiet });
    updateConfig(home, (cfg) => ({ ...cfg, pensionFundingAccountId: 'acc-demo-2' }));
    expect(await migrateAlertSettings(store, home)).toBe('migrated');
    expect(alertSettingsOf(await store.readAll())).toEqual({ pensionFundingAccountId: 'acc-demo-2' });
    expect('pensionFundingAccountId' in loadOrCreateConfig(home)).toBe(false);
    expect(await migrateAlertSettings(store, home)).toBe('none');

    // A stale local value never overrides what the store already holds.
    await setAlertSettings(store, { pensionFundingAccountId: 'acc-demo-3' });
    updateConfig(home, (cfg) => ({ ...cfg, pensionFundingAccountId: 'acc-demo-2' }));
    expect(await migrateAlertSettings(store, home)).toBe('dropped');
    expect(alertSettingsOf(await store.readAll())).toEqual({ pensionFundingAccountId: 'acc-demo-3' });
    expect((await store.readAll()).events.filter((e) => e.entity === 'setting')).toHaveLength(2);
  });
});
