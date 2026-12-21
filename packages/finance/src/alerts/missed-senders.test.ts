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
import { acceptItems, linkToExisting, mapAccount, readQueue, sendBackToReview, skipItems } from './review.js';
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
    const settings = { pensionFundingAccountId: mtb.id };
    const q = await readQueue(store, settings);
    expect(q.rows).toHaveLength(1);
    const [row] = q.rows;
    expect(row.match).toEqual({ accountId: mtb.id, reason: 'setting' });
    expect(row.categoryId).toBe(TRANSFER_CATEGORY_ID);
    expect(row.item.kind).toBe('transfer');

    const result = await acceptItems(store, [row.item.id], {}, undefined, settings);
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
    const settings = { pensionFundingAccountId: mtb.id };
    const ids = (await readQueue(store, settings)).rows.map((r) => r.item.id);
    await acceptItems(store, [ids[0]], {}, undefined, settings);
    await acceptItems(store, [ids[1]], {}, undefined, settings);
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
    for (const settings of [{}, { pensionFundingAccountId: mtb.id }]) {
      const rowsNow = (await readQueue(store, settings)).rows;
      expect(rowsNow.find((r) => r.item.sourceRef === 'm-up-8')!.duplicateOf?.id).toBe(manual.id);
      expect(rowsNow.find((r) => r.item.sourceRef === 'm-up-9')!.duplicateOf).toBeNull();
    }
  });

  it('"link to existing" leaves exactly one transaction carrying the Gmail message id, and a rerun queues nothing', async () => {
    const { store, sync, mtb, manual, c, client } = await withManualRow();
    const settings = { pensionFundingAccountId: mtb.id };
    const row = (await readQueue(store, settings)).rows.find((r) => r.item.sourceRef === 'm-up-8')!;
    await linkToExisting(store, row.item.id, row.duplicateOf!.id, undefined, settings);

    const { ledger } = await readLedger(store);
    expect(ledger.transactions).toHaveLength(1);
    expect(ledger.transactions[0]).toMatchObject({ id: manual.id, source: 'manual', sourceRef: 'm-up-8', amountMinor: 450000 });
    const q = await readQueue(store, settings);
    expect(q.rows.map((r) => r.item.sourceRef)).toEqual(['m-up-9']);
    expect(q.counts.accepted).toBe(1);

    // The forward sync from scratch and a period fetch both see it as booked.
    const again = await sync();
    expect(again.totals.queued).toBe(0);
    const period = await fetchPeriod({ store, client, from: '2026-03-01', to: '2026-03-25', now: c.now, sleep: c.sleep, includeSkipped: true });
    expect(period.totals).toMatchObject({ queued: 0, restored: 0 });
    expect((await readLedger(store)).ledger.transactions).toHaveLength(1);
    // A linked transaction is not offered again.
    expect((await readQueue(store, settings)).rows[0].duplicateOf).toBeNull();
  });

  it('sending a linked row back to review unlinks the hand-entered transaction and never deletes it', async () => {
    const { store, mtb, manual } = await withManualRow();
    const settings = { pensionFundingAccountId: mtb.id };
    const row = (await readQueue(store, settings)).rows.find((r) => r.item.sourceRef === 'm-up-8')!;
    await linkToExisting(store, row.item.id, manual.id, undefined, settings);
    await sendBackToReview(store, [row.item.id]);
    const { ledger } = await readLedger(store);
    expect(ledger.transactions).toHaveLength(1);
    expect(ledger.transactions[0]).toMatchObject({ id: manual.id, sourceRef: null });
    expect((await readQueue(store, settings)).rows.find((r) => r.item.sourceRef === 'm-up-8')!.duplicateOf?.id).toBe(manual.id);
  });

  it('refuses to link to a transaction of another amount, or to one booked from an alert', async () => {
    const { store, mtb } = await withManualRow();
    const settings = { pensionFundingAccountId: mtb.id };
    const [other] = await addTransaction(store, { type: 'transfer', date: '2026-03-20', fromAccountId: mtb.id, toAccountId: '', amount: '100', payee: 'Universal Pension' } as never);
    const q = await readQueue(store, settings);
    const second = q.rows.find((r) => r.item.sourceRef === 'm-up-9')!;
    await expect(linkToExisting(store, second.item.id, other.id, undefined, settings)).rejects.toThrow(/amounts differ/);
    const first = q.rows.find((r) => r.item.sourceRef === 'm-up-8')!;
    await skipItems(store, [first.item.id]);
    await acceptItems(store, [second.item.id], {}, undefined, settings);
    const booked = (await readLedger(store)).ledger.transactions.find((t) => t.source === 'alert')!;
    await expect(linkToExisting(store, first.item.id, booked.id, undefined, settings)).rejects.toThrow(/no pending review item|entered by hand/);
  });
});

describe('a card payment reported twice by Standard Chartered', () => {
  it('pairs the payment confirmation with the account debit alert, and suggests a transfer for the debit', async () => {
    const { store, sync } = setup([scbPayment('m-sp-3', '2026-03-12T16:44:00Z'), scbDebit('m-sd-1', '2026-03-12T16:45:00Z', '12-Mar-26')]);
    await sync();
    const q = await readQueue(store);
    const pay = q.rows.find((r) => r.item.sourceRef === 'm-sp-3')!;
    const debit = q.rows.find((r) => r.item.sourceRef === 'm-sd-1')!;
    expect(pay.pairedWith).toMatchObject({ itemId: debit.item.id, status: 'pending' });
    expect(debit.pairedWith).toMatchObject({ itemId: pay.item.id, status: 'pending' });
    expect(debit.categoryId).toBe(TRANSFER_CATEGORY_ID);
    expect(pay.categoryId).toBe(TRANSFER_CATEGORY_ID);
  });

  it('does not pair different amounts', async () => {
    const { store, sync } = setup([scbPayment('m-sp-4', '2026-03-12T16:44:00Z'), scbDebit('m-sd-2', '2026-03-12T16:45:00Z', '12-Mar-26', '24999.00')]);
    await sync();
    const q = await readQueue(store);
    expect(q.rows.every((r) => r.pairedWith === null)).toBe(true);
    expect(q.rows.find((r) => r.item.sourceRef === 'm-sd-2')!.categoryId).not.toBe(TRANSFER_CATEGORY_ID);
  });
});
