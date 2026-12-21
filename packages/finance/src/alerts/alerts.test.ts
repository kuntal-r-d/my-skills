import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createConnectorClient } from '../connector/client.js';
import { FakeConnector, type FakeMail } from '../connector/fake-connector.js';
import { FolderBackend } from '../store/backend.js';
import { entitiesOf } from '../store/events.js';
import { FinanceStore } from '../store/store.js';
import { addAccount, addTransaction, readLedger } from '../ledger/ledger-store.js';
import { TRANSFER_CATEGORY_ID } from '../ledger/model.js';
import { bodyLines, cleanMerchant, dayMonYear, labelledValues, monthDayNear, slashDateNear } from './text.js';
import { parseAlert, SENDER_PARSERS } from './senders/index.js';
import { acceptItems, addRule, editItems, mapAccount, readQueue, skipItems, type ReviewItem } from './review.js';
import { syncAlerts, type SyncCursor } from './sync.js';
import { isSkip, type AlertMessage, type AlertRow, type ParseOutcome } from './types.js';

// Every name, number, amount and date in this file is invented. The layouts
// follow the masked structure in ibud-alert-layouts.md; no real alert was
// copied.

const MARKER = 'UNPARSED-BODY-TEXT-7Q';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `ibud-alerts-${tag}-${Math.random().toString(36).slice(2)}-`));
  dirs.push(dir);
  return dir;
}

const quiet = { warn: () => {} };

function folderStore(now: () => number = () => Date.now()) {
  const root = tempDir('store');
  return new FinanceStore({ backend: new FolderBackend(join(root, 'store'), 'dev-a'), deviceId: 'dev-a', cacheDir: join(root, '.cache'), now, logger: quiet });
}

function msg(id: string, from: string, subject: string, date: string, body: string, html = false): AlertMessage & FakeMail {
  return { id, from, subject, date, body, bodyContentType: html ? 'text/html' : 'text/plain' };
}

function rows(result: ReturnType<typeof parseAlert>): AlertRow[] {
  if (isSkip(result)) throw new Error(`skipped: ${result.skip}`);
  return result.transactions;
}

function table(pairs: [string, string][]): string {
  return `<table>${pairs.map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join('')}</table>`;
}

// --- Synthetic alerts, one builder per layout --------------------------------

const BRAC = 'BRAC Bank Astha <astha@bracbank.com>';
const SCB = 'Standard Chartered <SMSBanking.BD@sc.com>';
const MTB = 'MTB Neo <adc.admin@mutualtrustbank.com>';
const CITY = 'Citytouch <citytouch@thecitybank.com>';
const EBL = 'EBL Alerts <cardalerts@ebl-bd.com>';

const bracDebit = (id: string, date: string, amount = '1,23,456.78') =>
  msg(
    id,
    BRAC,
    'NPSB Transaction completed successfully',
    date,
    `Dear Customer,\nYour BBL A/C: ********4321 has been Debited by Tk ${amount} for Fund Transfer. Credited to A/C: *******9876.\nAvailable Balance: Tk 2,00,000.00\n${MARKER}`,
  );

const scbCard = (id: string) =>
  msg(
    id,
    SCB,
    'Standard Chartered Transaction Alert',
    '2026-03-15T09:10:00Z',
    `<html><body><table><tr><td>Card Alerts</td></tr><tr><td>March 15, 2026 3:09 PM</td></tr><tr><td>A local e-transaction of BDT 1350 was made using your card ending with 5678 at DEMO GROCERS 0123456789 BD on 15-Mar-26. Available limit BDT 50,000.00. ${MARKER}</td></tr></table></body></html>`,
    true,
  );

const mtbBkash = (id: string, when = '4/3/2026 9:15:00 PM', emailDate = '2026-04-03T15:20:00Z', type = 'Transfer to bKash Account') =>
  msg(
    id,
    MTB,
    'Successful Transfer to bKash Account',
    emailDate,
    `<p>Dear DEMO PERSON,</p>${table([
      ['Transaction type', ':</td><td>' + type],
      ['From account number', ':</td><td>123*****456'],
      ['To account number', ':</td><td>01700009999'],
      ['To account name', ':</td><td>DEMO PERSON'],
      ['Amount transferred', ':</td><td>BDT. 3,000.00'],
      ['Transaction date and time', ':</td><td>' + when],
    ])}<p>${MARKER}</p>`,
    true,
  );

const cityTransfer = (id: string) =>
  msg(
    id,
    CITY,
    'You made a Fund Transfer',
    '2026-03-20T12:46:00Z',
    `<p>You have transferred BDT 10,000.00 to Account/Card ****1111</p>${table([
      ['Transaction Type', 'Fund Transfer (NPSB)'],
      ['Transferred Amount', 'BDT 10,000.00'],
      ['Service Charge', 'BDT 10.00'],
      ['VAT', 'BDT 1.50'],
      ['Grand Total', 'BDT 10,011.50'],
      ['From Account/Card', '222****3333'],
      ['To Account', '****1111'],
      ['Remarks', MARKER],
      ['Date &amp; Time', '2026-03-20 18:45:10'],
    ])}`,
    true,
  );

const eblCard = (id: string, overrides: Record<string, string> = {}, emailDate = '2026-03-04T07:06:00Z') => {
  const fields: Record<string, string> = {
    'Card Number': '123456******7890',
    'Client Name': 'DEMO PERSON',
    'Transaction Date': '3/4/2026 1:05:00 PM',
    'Transaction Amount': '1,234.50',
    'Transaction Currency': 'BDT',
    'Transaction Type': 'PURCHASE',
    'Merchant Name': 'DEMO CAFE DHAKA          BD',
    'Available Amount': `99,999.00 ${MARKER}`,
    ...overrides,
  };
  return msg(id, EBL, 'EBL Transaction Alert', emailDate, table(Object.entries(fields)), true);
};

// -----------------------------------------------------------------------------

describe('text helpers', () => {
  it('turns HTML tables into label | value lines and reads values on the same or the next line', () => {
    const lines = bodyLines('<style>p{}</style><table><tr><td>Bank</td><td>DEMO&nbsp;BANK</td></tr></table><p>Banking hours</p><p>Amount:</p><p>Tk 5</p>');
    expect(lines).toEqual(['Bank | DEMO BANK', 'Banking hours', 'Amount:', 'Tk 5']);
    const values = labelledValues(lines, ['Bank', 'Amount']);
    expect(values.get('bank')).toBe('DEMO BANK');
    expect(values.get('amount')).toBe('Tk 5');
  });

  it('reads month/day dates near the email date, and dd-MON-yyyy dates', () => {
    expect(monthDayNear(3, 4, 2026, '2026-03-05')).toBe('2026-03-04');
    expect(monthDayNear(3, 4, 2026, '2026-04-03')).toBeNull();
    expect(monthDayNear(13, 4, 2026, '2026-04-03')).toBeNull();
    expect(dayMonYear('05-DEC-2026 10:15 PM')).toEqual({ date: '2026-12-05', time: '22:15' });
    expect(dayMonYear('5-Dec-2026 22:15')).toEqual({ date: '2026-12-05', time: '22:15' });
    expect(dayMonYear('2026-12-05')).toBeNull();
  });

  it('reads a value after a lone colon line or a colon cell', () => {
    expect(labelledValues(['Transaction type', ':', 'Card Bill Payment'], ['Transaction type']).get('transaction type')).toBe('Card Bill Payment');
    expect(labelledValues(['Transaction type | : | Card Bill Payment'], ['Transaction type']).get('transaction type')).toBe('Card Bill Payment');
  });

  it('settles an unstated day and month order against the email date, or refuses', () => {
    expect(slashDateNear(3, 4, 2026, '2026-04-03')).toBe('2026-04-03');
    expect(slashDateNear(3, 4, 2026, '2026-03-04')).toBe('2026-03-04');
    expect(slashDateNear(5, 5, 2026, '2026-05-05')).toBe('2026-05-05');
    expect(slashDateNear(3, 4, 2026, '2026-06-01')).toBeNull();
  });

  it('trims terminal numbers and a trailing BD from a merchant', () => {
    expect(cleanMerchant('DEMO GROCERS 0123456789 BD')).toBe('DEMO GROCERS');
    expect(cleanMerchant('DEMO SHOP0123456')).toBe('DEMO SHOP');
    expect(cleanMerchant('DEMO CAFE DHAKA          BD')).toBe('DEMO CAFE DHAKA');
  });
});

describe('AC-4.1 sender parsers', () => {
  it('has one parser per configured sender', () => {
    expect(SENDER_PARSERS.map((p) => p.id)).toEqual(['brac-astha', 'brac-card', 'scb', 'scb-card-payment', 'mtb', 'mtb-card', 'city-citytouch', 'city-account', 'ebl-card', 'upension']);
  });

  it('BRAC: debit with lakh commas, the email time in Asia/Dhaka, and the counterpart tail', () => {
    // 20:30 UTC is 02:30 the next day in Dhaka.
    const [row] = rows(parseAlert(bracDebit('m-brac-1', '2026-03-14T20:30:00Z')));
    expect(row).toMatchObject({
      sourceRef: 'm-brac-1',
      institution: 'brac',
      accountTail: '4321',
      date: '2026-03-15',
      time: '02:30',
      amountMinor: 12345678,
      direction: 'out',
      kind: 'expense',
      channel: 'NPSB',
      counterpartTail: '9876',
    });
  });

  it('BRAC: a credit is money in, and a bKash transfer is a transfer', () => {
    const credit = rows(
      parseAlert(msg('m-brac-2', BRAC, 'Transaction completed successfully', '2026-03-14T04:00:00Z', 'Your BBL A/C: ****4321 has been Credited by Tk 750.5 by BEFTN.')),
    )[0];
    expect(credit).toMatchObject({ direction: 'in', kind: 'income', amountMinor: 75050, date: '2026-03-14', time: '10:00' });
    const bkash = rows(
      parseAlert(
        msg('m-brac-3', BRAC, 'bKash Fund Transfer Success', '2026-03-14T04:00:00Z', 'Dear Customer,\nTk 5,000.00 has been transferred from your BBL A/C : 1**4321 to BKASH wallet: 01700001234. Your BBL A/C balance is now Tk. 9,000.00'),
      ),
    )[0];
    expect(bkash).toMatchObject({ direction: 'out', kind: 'transfer', channel: 'wallet', payee: 'bKash', counterpartTail: '1234', amountMinor: 500000 });
  });

  it('Standard Chartered: account debit and deposit, and a card purchase with the merchant cleaned', () => {
    const debit = rows(
      parseAlert(
        msg(
          'm-scb-1',
          SCB,
          'Standard Chartered Transaction Alert',
          '2026-03-14T16:06:00Z',
          '<table><tr><td>Alerts CASA</td></tr><tr><td>March 14, 2026 10:05 PM</td></tr><tr><td>BDT 2,500.00 was debited from Acc. ending xxxxxxxx1234 on 14-Mar-26. Available balance BDT 10,000.00</td></tr></table>',
          true,
        ),
      ),
    )[0];
    expect(debit).toMatchObject({ accountTail: '1234', accountType: 'bank', date: '2026-03-14', time: '22:05', amountMinor: 250000, direction: 'out' });
    const deposit = rows(
      parseAlert(msg('m-scb-2', SCB, 'Standard Chartered Transaction Alert', '2026-03-14T04:00:00Z', 'BDT 12,00,000.25 was deposited to Account ending xx1234 on 14-Mar-26')),
    )[0];
    expect(deposit).toMatchObject({ direction: 'in', kind: 'income', amountMinor: 120000025 });
    const card = rows(parseAlert(scbCard('m-scb-3')))[0];
    expect(card).toMatchObject({ accountTail: '5678', accountType: 'card', date: '2026-03-15', time: '15:09', amountMinor: 135000, payee: 'DEMO GROCERS', channel: 'card' });
  });

  it('BRAC: the BEFTN and NPSB wordings', () => {
    const beftn = rows(
      parseAlert(msg('m-brac-4', BRAC, 'BEFTN Transaction completed successfully', '2026-03-14T04:00:00Z', 'Your BBL A/C: 1**4321 has been debited by Tk 2,500.00 for Demo Purpose to A/C: 2**7777.\nYour BBL A/C balance is Tk. 1.00.')),
    )[0];
    expect(beftn).toMatchObject({ amountMinor: 250000, direction: 'out', channel: 'BEFTN', counterpartTail: '7777' });
    const npsb = rows(
      parseAlert(
        msg(
          'm-brac-5',
          BRAC,
          'NPSB Transaction completed successfully',
          '2026-03-14T04:00:00Z',
          '<p>Your BBL A/C: 1**4321 has been Debited by Tk 1,00,000.00 (including charges) for<br>an NPSB transfer to A/C: 3**8888 . Your available balance is Tk. 5.00.</p>',
          true,
        ),
      ),
    )[0];
    expect(npsb).toMatchObject({ amountMinor: 10000000, channel: 'NPSB', counterpartTail: '8888' });
    // Unknown success subjects are read, so an unknown wording is a warning rather than silence.
    const odd = parseAlert(msg('m-brac-6', BRAC, 'Mobile Recharge Transaction completed successfully', '2026-03-14T04:00:00Z', 'Your recharge is done.')) as ParseOutcome;
    expect(odd.transactions).toEqual([]);
    expect(isSkip(parseAlert(msg('m-brac-7', BRAC, 'Login successfully', '2026-03-14T04:00:00Z', MARKER)))).toBe(true);
  });

  it('Standard Chartered: the local transaction wording, and the converted international wordings flagged', () => {
    const card = (id: string, sentence: string) =>
      parseAlert(msg(id, SCB, 'Standard Chartered Transaction Alert', '2026-03-15T09:10:00Z', `<p>Alerts</p><p>March 15, 2026 3:09 PM</p><p>Dear Client,</p><p>${sentence}</p>`, true)) as ParseOutcome;
    const local = card('m-scb-4', 'A local transaction of BDT 450.00 was made using your card ending with 5678 at DEMO BAKERY DHAKA BD on 15-Mar-26. Your available credit limit is now BDT 1.00.');
    expect(local.warnings).toEqual([]);
    expect(local.transactions[0]).toMatchObject({ amountMinor: 45000, payee: 'DEMO BAKERY DHAKA', description: 'Card purchase (local transaction)' });
    const intl = card('m-scb-5', 'An international e-transaction equivalent to BDT 1,210.00 was made using your card ending with 5678 at DEMO SOFTWARE on 15-Mar-26.');
    expect(intl.transactions[0]).toMatchObject({ amountMinor: 121000, payee: 'DEMO SOFTWARE' });
    expect(intl.warnings[0]).toMatch(/international/);
    const other = card('m-scb-6', 'An online transaction equivalent to BDT 99.00 was made using your card ending with 5678 at DEMO.LTD SHOP on 15-Mar-26.');
    expect(other.transactions[0]).toMatchObject({ amountMinor: 9900 });
    expect(other.warnings).toHaveLength(1);
    const atm = card('m-scb-7', 'A local ATM cash transaction of BDT 500.00 was made using your card ending with 5678 at DEMO ATM on 15-Mar-26.');
    expect(atm.transactions).toEqual([]);
  });

  it('MTB: label layout, BDT. amounts, and the measured month/day order', () => {
    const [row] = rows(parseAlert(mtbBkash('m-mtb-1')));
    expect(row).toMatchObject({
      accountTail: '456',
      date: '2026-04-03',
      time: '21:15',
      amountMinor: 300000,
      kind: 'transfer',
      payee: 'bKash',
      counterpartTail: '9999',
    });
    // A three-line layout (label, a lone colon, value), and the NPSB type naming the bank.
    const npsb = msg(
      'm-mtb-3',
      MTB,
      'Other Bank Fund Transfer Through NPSB is Successful',
      '2026-07-12T10:00:00Z',
      [
        'Dear DEMO PERSON,',
        'Transaction type', ':', 'Other Bank Fund Transfer Through NPSB',
        'From account number', ':', '123*****456',
        'To account number', ':', '987*****321',
        'Bank', ':', 'DEMO COMMERCIAL BANK PLC.',
        'Amount transferred', ':', 'BDT. 12,000.00',
        'Transaction date and time', ':', '7/12/2026 3:55:00 PM',
      ].join('\n'),
    );
    expect(rows(parseAlert(npsb))[0]).toMatchObject({ date: '2026-07-12', time: '15:55', amountMinor: 1200000, kind: 'transfer', channel: 'NPSB', payee: 'Demo Commercial Bank', counterpartTail: '321' });
  });

  it('MTB card: purchase, reversal, and a foreign amount kept as printed', () => {
    const mtbCard = (id: string, type: string, amount: string) =>
      msg(
        id,
        'MTB <noreply.transaction@mutualtrustbank.com>',
        `MTB Card Transaction Alert(${type})`,
        '2026-12-05T15:20:00Z',
        `<p>Dear DEMO PERSON,</p><table>${[
          ['Transaction Date & Time', '05-DEC-2026 21:14'],
          ['Transaction Type', type],
          ['Transaction Amount', amount],
          ['Merchant Name', 'DEMO SUPERSHOP<br>DEMO ROAD<br>DHAKA'],
          ['Card No.', '123456***4444'],
          ['Available Balance', `BDT 1.00 ${MARKER}`],
        ]
          .map(([k, v]) => `<tr><td>${k}</td></tr><tr><td>${v}</td></tr>`)
          .join('')}</table>`,
        true,
      );
    expect(rows(parseAlert(mtbCard('m-mc-1', 'Purchase', 'BDT 2,345.50')))[0]).toMatchObject({
      institution: 'mtb',
      accountType: 'card',
      accountTail: '4444',
      date: '2026-12-05',
      time: '21:14',
      amountMinor: 234550,
      direction: 'out',
      payee: 'DEMO SUPERSHOP',
    });
    expect(rows(parseAlert(mtbCard('m-mc-2', 'Reversal', 'BDT 100.00')))[0]).toMatchObject({ direction: 'in', kind: 'income' });
    expect(rows(parseAlert(mtbCard('m-mc-3', 'Purchase', 'USD 9.99')))[0]).toMatchObject({ amountMinor: null, foreign: { currency: 'USD', amount: '9.99' } });
    expect((parseAlert(mtbCard('m-mc-4', 'Cash Advance', 'BDT 1.00')) as ParseOutcome).warnings[0]).toMatch(/Mutual Trust Bank card/);
  });

  it('City: the transfer and its service charge plus VAT as a separate fee row', () => {
    const result = parseAlert(cityTransfer('m-city-1')) as ParseOutcome;
    expect(result.warnings).toEqual([]);
    expect(result.transactions).toHaveLength(2);
    expect(result.transactions[0]).toMatchObject({ sourceRef: 'm-city-1', amountMinor: 1000000, accountTail: '3333', date: '2026-03-20', time: '18:45', counterpartTail: '1111' });
    expect(result.transactions[1]).toMatchObject({ sourceRef: 'm-city-1#fee', amountMinor: 1150, kind: 'fee', direction: 'out' });
  });

  it('City: a wallet transfer with no charge is one transfer row', () => {
    const body = table([
      ['Transaction Type', 'bKash Transfer'],
      ['Transferred Amount', 'BDT 2,000.00'],
      ['Service Charge', 'BDT 0.00'],
      ['VAT', 'BDT 0.00'],
      ['From Account/Card', '222****3333'],
      ['Beneficiary Wallet Number', '017*****22'],
      ['Date and Time', '2026-03-21 08:00:00'],
    ]);
    const result = parseAlert(msg('m-city-2', CITY, 'You made a Mobile Wallet Transfer', '2026-03-21T02:00:00Z', body, true)) as ParseOutcome;
    expect(result.transactions).toHaveLength(1);
    expect(result.transactions[0]).toMatchObject({ kind: 'transfer', channel: 'wallet', payee: 'bKash', counterpartTail: null });
  });

  it('City: a Payment through Citytouch with a dd-Mon-yyyy date, and its fee row', () => {
    const body = [
      'Transaction Alert',
      'You made a BDT 1,200.00 Payment',
      'DEMO UTILITY',
      'Bill Payment',
      'Amount',
      'BDT 1,200.00',
      'Service Charge',
      'BDT 5.00',
      'VAT',
      'BDT 0.75',
      'Total Amount',
      'BDT 1,205.75',
      'From Account Number',
      '222000***3333',
      'Date & Time',
      '11-Apr-2026 09:30 AM',
    ].join('\n');
    const result = parseAlert(msg('m-city-3', CITY, 'You made a Payment through Citytouch', '2026-04-11T03:31:00Z', body)) as ParseOutcome;
    expect(result.warnings).toEqual([]);
    expect(result.transactions[0]).toMatchObject({ amountMinor: 120000, accountTail: '3333', date: '2026-04-11', time: '09:30', kind: 'expense', description: 'Payment through Citytouch' });
    expect(result.transactions[1]).toMatchObject({ sourceRef: 'm-city-3#fee', amountMinor: 575, kind: 'fee' });
  });

  it('City account: a deposit read from subject and body, a withdrawal from the subject alone', () => {
    const FROM = 'City Bank <noreply@citybankplc.com>';
    const deposit = parseAlert(
      msg(
        'm-ca-1',
        FROM,
        'BDT 12,345.00 Deposited to A/C 12345*****678',
        '2026-12-08T04:00:00Z',
        '<p>Credit Alert</p><p>You received BDT 12,345.00 as Demo Credit</p><p>Account</p><p>12345*****678 DEMO SAVINGS A/C</p><p>Date</p><p>08-DEC-2026 09:59 AM</p><p>Amount</p><p>BDT 12,345.00</p><p>Available Balance</p><p>BDT 1.00</p>',
        true,
      ),
    ) as ParseOutcome;
    expect(deposit.warnings).toEqual([]);
    expect(deposit.transactions[0]).toMatchObject({ institution: 'city', accountTail: '678', date: '2026-12-08', time: '09:59', amountMinor: 1234500, direction: 'in', description: 'Deposit (Demo Credit)' });
    const withdrawal = rows(
      parseAlert(msg('m-ca-2', FROM, 'BDT 20,000.00 Withdrawn from Your Account Ending in **5678', '2026-07-04T18:30:00Z', 'To view the message, please use an HTML compatible email viewer!')),
    )[0];
    expect(withdrawal).toMatchObject({ accountTail: '5678', date: '2026-07-05', time: '00:30', amountMinor: 2000000, direction: 'out', description: 'Withdrawal' });
    expect(isSkip(parseAlert(msg('m-ca-3', FROM, 'E-statement for the month of November 2026', '2026-12-06T04:00:00Z', MARKER)))).toBe(true);
  });

  it('EBL: purchase, refund, and a foreign amount kept as printed with no BDT amount', () => {
    expect(rows(parseAlert(eblCard('m-ebl-1')))[0]).toMatchObject({
      accountTail: '7890',
      accountType: 'card',
      date: '2026-03-04',
      time: '13:05',
      amountMinor: 123450,
      direction: 'out',
      payee: 'DEMO CAFE DHAKA',
    });
    expect(rows(parseAlert(eblCard('m-ebl-2', { 'Transaction Type': 'REFUND', 'Transaction Amount': '500' })))[0]).toMatchObject({
      direction: 'in',
      kind: 'income',
      amountMinor: 50000,
    });
    expect(rows(parseAlert(eblCard('m-ebl-4', { 'Transaction Type': 'PAYMENT', 'Transaction Amount': '20000', 'Merchant Name': '' })))[0]).toMatchObject({
      direction: 'in',
      kind: 'transfer',
      payee: 'Card payment',
      amountMinor: 2000000,
    });
    expect(rows(parseAlert(eblCard('m-ebl-3', { 'Transaction Currency': 'USD', 'Transaction Amount': '15.99' })))[0]).toMatchObject({
      amountMinor: null,
      foreign: { currency: 'USD', amount: '15.99' },
    });
  });
});

describe('AC-4.4 unknown layouts are warnings, never guesses', () => {
  const cases: [string, AlertMessage, RegExp][] = [
    ['BRAC', msg('m-x-1', BRAC, 'Transaction completed successfully', '2026-03-14T04:00:00Z', 'Your account was charged.'), /BRAC Bank/],
    [
      'Standard Chartered card',
      msg('m-x-2', SCB, 'Standard Chartered Transaction Alert', '2026-03-14T04:00:00Z', 'Cash of BDT 500.00 was withdrawn using your card ending with 5678 at DEMO ATM on 14-Mar-26'),
      /Standard Chartered/,
    ],
    ['MTB type', mtbBkash('m-x-3', undefined, undefined, 'Cash Withdrawal'), /Mutual Trust Bank/],
    ['MTB date', mtbBkash('m-x-4', '4/3/2026 9:15:00 PM', '2026-06-01T03:00:00Z'), /more than three days/],
    ['EBL type', eblCard('m-x-5', { 'Transaction Type': 'CASH WITHDRAWAL' }), /Eastern Bank/],
    ['City', msg('m-x-6', CITY, 'You made a Payment through Citytouch', '2026-03-14T04:00:00Z', '<p>Thank you</p>', true), /City Bank/],
  ];
  it.each(cases)('%s', (_name, message, label) => {
    const result = parseAlert(message) as ParseOutcome;
    expect(result.transactions).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(label);
    expect(result.warnings[0]).toContain(`Gmail message ${message.id}`);
  });

  it('a parser that throws gives a warning', () => {
    const boom = { ...SENDER_PARSERS[0], parse: () => { throw new Error('boom'); } };
    const result = parseAlert(bracDebit('m-x-7', '2026-03-14T04:00:00Z'), [boom]) as ParseOutcome;
    expect(result).toEqual({ transactions: [], warnings: [expect.stringContaining('Gmail message m-x-7')] });
  });
});

// --- The sync job -------------------------------------------------------------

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
  return { fake, c, client, store };
}

const MAILBOX = (): FakeMail[] => [
  bracDebit('m-1', '2026-03-10T04:00:00Z', '1,000.00'),
  bracDebit('m-2', '2026-03-12T04:00:00Z', '2,000.00'),
  msg('m-otp', BRAC, 'Your OTP for login', '2026-03-12T05:00:00Z', `Your code is 123456 ${MARKER}`),
  msg('m-login', BRAC, 'Login Notification', '2026-03-12T05:00:00Z', 'You logged in.'),
  scbCard('m-3'),
  mtbBkash('m-4', '3/20/2026 10:00:00 AM', '2026-03-20T04:01:00Z'),
  cityTransfer('m-5'),
  eblCard('m-6', {}, '2026-03-04T07:06:00Z'),
  msg('m-ebl-otp', EBL, 'EBL Verification Code', '2026-03-05T07:06:00Z', `123456 ${MARKER}`),
  msg('m-bad', MTB, 'Fund Transfer Notification', '2026-03-25T04:00:00Z', 'Something new'),
  // Another sender's mail that a broad search might return is ignored.
  msg('m-other', 'Promo <offers@shop.example>', 'EBL Transaction Alert', '2026-03-25T04:00:00Z', 'hello'),
];

describe('AC-4.2, AC-4.3 the sync job', () => {
  it('queues each row once, skips security mails on the subject, and calls only search_mail', async () => {
    const { fake, client, store, c } = setup(MAILBOX());
    const parseSpies = SENDER_PARSERS.map((p) => vi.spyOn(p, 'parse'));
    try {
      const first = await syncAlerts({ store, client, since: '2026-03-01', now: c.now, sleep: c.sleep });
      expect(first.status).toBe('done');
      // The EBL OTP mail is not even returned: EBL is searched by its alert subject.
      expect(first.totals).toMatchObject({ queued: 7, warnings: 1, skippedSecurity: 1, skippedOther: 1, alreadySeen: 0 });
      expect(first.perSender['brac-astha']).toMatchObject({ messages: 4, queued: 2, skippedSecurity: 1, skippedOther: 1 });
      // AC-4.3: no message body was fetched and the OTP mails never reached a parser.
      expect(fake.toolsCalled()).not.toContain('fetch_mail_message');
      expect([...new Set(fake.toolsCalled())].sort()).toEqual(['list_accounts', 'search_mail']);
      const parsedIds = parseSpies.flatMap((s) => s.mock.calls.map(([m]) => m.id));
      expect(parsedIds).not.toContain('m-otp');
      expect(parsedIds).not.toContain('m-ebl-otp');
      expect(parsedIds).not.toContain('m-login');

      // AC-4.2: a second run over the same mail queues nothing.
      const before = (await store.readAll()).events.filter((e) => e.entity === 'reviewItem').length;
      const again = await syncAlerts({ store, client, since: '2026-03-01', now: c.now, sleep: c.sleep });
      expect(again.totals.queued + again.totals.warnings).toBe(0);
      const after = (await store.readAll()).events.filter((e) => e.entity === 'reviewItem').length;
      expect(after).toBe(before);

      // Even with the cursors gone, the message ids stop a second queueing.
      const state = (await store.readAll()).state;
      await store.append(entitiesOf<SyncCursor>(state, 'syncCursor').map((cur) => ({ entity: 'syncCursor' as const, op: 'delete' as const, payload: { id: cur.id } })));
      const fresh = await syncAlerts({ store, client, since: '2026-03-01', now: c.now, sleep: c.sleep });
      expect(fresh.totals.queued + fresh.totals.warnings).toBe(0);
      expect(fresh.totals.alreadySeen).toBe(8);
    } finally {
      parseSpies.forEach((s) => s.mockRestore());
    }
  });

  it('AC-4.6 resumes from its cursor after QUOTA_EXCEEDED mid-run, with no gap and no duplicate', async () => {
    const mail = MAILBOX();
    const { fake, client, store, c } = setup(mail);
    // Let a few windows through, then refuse every call for a while.
    let calls = 0;
    const realFetch = fake.fetch;
    const failing: typeof realFetch = async (url, init) => {
      calls += 1;
      if (calls === 4) fake.failNext('quota', 1, ['search_mail']);
      return realFetch(url, init);
    };
    const paused = await syncAlerts({
      store,
      client: createConnectorClient({ token: async () => fake.token, fetch: failing, now: c.now, sleep: c.sleep, pacing: { callsPerMinute: 10_000 } }),
      since: '2026-03-01',
      now: c.now,
      sleep: c.sleep,
      maxRateLimitWaits: 0,
    });
    expect(paused.status).toBe('paused');
    expect(paused.error).toMatch(/rate limit/);
    const partial = entitiesOf<ReviewItem>((await store.readAll()).state, 'reviewItem').length;
    expect(partial).toBeLessThan(8);

    const resumed = await syncAlerts({ store, client, since: '2026-03-01', now: c.now, sleep: c.sleep });
    expect(resumed.status).toBe('done');
    const items = entitiesOf<ReviewItem>((await store.readAll()).state, 'reviewItem');
    expect(items.map((i) => i.sourceRef).sort()).toEqual(['m-1', 'm-2', 'm-3', 'm-4', 'm-5', 'm-5#fee', 'm-6', 'm-bad'].sort());
    expect(new Set(items.map((i) => i.id)).size).toBe(items.length);
  });

  it('waits out a rate limit and carries on when allowed to', async () => {
    const { fake, client, store, c } = setup(MAILBOX());
    fake.failNext('quota', 1, ['search_mail']);
    const waits: number[] = [];
    const report = await syncAlerts({ store, client, since: '2026-03-01', now: c.now, sleep: async (ms) => { waits.push(ms); await c.sleep(ms); }, onProgress: () => {} });
    expect(report.status).toBe('done');
    expect(waits).toEqual([30_000]);
    expect(report.totals.queued).toBe(7);
  });
});

// --- The review queue ---------------------------------------------------------

async function seeded() {
  const { client, store, c } = setup(MAILBOX());
  await addAccount(store, { name: 'Demo BRAC savings', institution: 'BRAC Bank', kind: 'bank', last4: '4321', openingBalance: '0', openingDate: '2026-01-01' });
  await addAccount(store, { name: 'Demo SC card', institution: 'Standard Chartered', kind: 'card', last4: '5678', openingBalance: '0', openingDate: '2026-01-01' });
  await syncAlerts({ store, client, since: '2026-03-01', now: c.now, sleep: c.sleep });
  return { store, client, c };
}

describe('the review queue', () => {
  it('matches accounts by institution and last digits, suggests categories, and lists warnings', async () => {
    const { store } = await seeded();
    const q = await readQueue(store);
    expect(q.counts).toMatchObject({ pending: 7, warnings: 1 });
    const bySource = new Map(q.rows.map((r) => [r.item.sourceRef, r]));
    expect(bySource.get('m-1')!.match.reason).toBe('matched');
    expect(bySource.get('m-3')!.match.reason).toBe('matched');
    expect(bySource.get('m-6')!.match.reason).toBe('none');
    expect(bySource.get('m-4')!.categoryId).toBe(TRANSFER_CATEGORY_ID);
    expect(bySource.get('m-5#fee')!.categoryId).toBe('cat-expense-fees-and-charges');
    expect(q.warnings[0].warnings[0]).toContain('Gmail message m-bad');
  });

  it('AC-4.5 skipping writes nothing to the ledger; accepting writes exactly one transaction event', async () => {
    const { store } = await seeded();
    const q = await readQueue(store);
    const id = (ref: string) => q.rows.find((r) => r.item.sourceRef === ref)!.item.id;
    const txEvents = async () => (await store.readAll()).events.filter((e) => e.entity === 'transaction').length;

    await skipItems(store, [id('m-2')]);
    expect(await txEvents()).toBe(0);
    expect((await readQueue(store)).counts).toMatchObject({ pending: 6, skipped: 1 });

    await acceptItems(store, [id('m-1')], { [id('m-1')]: { categoryId: 'cat-expense-other-expense', payee: 'Demo landlord' } });
    expect(await txEvents()).toBe(1);
    const { ledger } = await readLedger(store);
    expect(ledger.transactions[0]).toMatchObject({ source: 'alert', sourceRef: 'm-1', amountMinor: 100000, direction: 'out', payee: 'Demo landlord', date: '2026-03-10' });

    // Accepting the same row again is refused; it is no longer pending.
    await expect(acceptItems(store, [id('m-1')])).rejects.toThrow(/no pending review item/);
    expect(await txEvents()).toBe(1);
  });

  it('refuses to accept a row with no account or no BDT amount, all or nothing', async () => {
    const { store } = await seeded();
    const q = await readQueue(store);
    const ebl = q.rows.find((r) => r.item.sourceRef === 'm-6')!.item.id;
    const brac = q.rows.find((r) => r.item.sourceRef === 'm-1')!.item.id;
    await expect(acceptItems(store, [brac, ebl])).rejects.toThrow(/choose or create the account/);
    expect((await store.readAll()).events.filter((e) => e.entity === 'transaction')).toHaveLength(0);
  });

  it('mapping a number to an account applies to every waiting row with it and is remembered', async () => {
    const { store, c } = await seeded();
    const card = await addAccount(store, { name: 'Demo EBL card', institution: 'Other', kind: 'card', last4: '', openingBalance: '0', openingDate: '2026-01-01' });
    const q = await readQueue(store);
    const ebl = q.rows.find((r) => r.item.sourceRef === 'm-6')!;
    expect(await mapAccount(store, ebl.item.id, card.id)).toBe(1);
    // A later alert for the same card matches by the mapping.
    const later = new FakeConnector();
    later.mail.push(eblCard('m-7', { 'Transaction Date': '4/1/2026 1:05:00 PM' }, '2026-04-01T07:06:00Z'));
    await c.sleep(2 * 86_400_000);
    await syncAlerts({
      store,
      client: createConnectorClient({ token: async () => later.token, fetch: later.fetch, now: c.now, sleep: c.sleep, pacing: { callsPerMinute: 10_000 } }),
      since: '2026-03-01',
      now: c.now,
      sleep: c.sleep,
    });
    const rows2 = (await readQueue(store)).rows;
    expect(rows2.find((r) => r.item.sourceRef === 'm-7')!.match).toEqual({ accountId: card.id, reason: 'mapped' });
    expect(rows2.find((r) => r.item.sourceRef === 'm-6')!.accountId).toBe(card.id);
  });

  it('a foreign amount is accepted only once its BDT amount is entered', async () => {
    const fake = new FakeConnector();
    fake.mail.push(eblCard('m-usd', { 'Transaction Currency': 'USD', 'Transaction Amount': '15.99' }, '2026-03-04T07:06:00Z'));
    const c = clock();
    const store = folderStore(c.now);
    const client = createConnectorClient({ token: async () => fake.token, fetch: fake.fetch, now: c.now, sleep: c.sleep, pacing: { callsPerMinute: 10_000 } });
    const card = await addAccount(store, { name: 'Demo EBL card', institution: 'Eastern Bank', kind: 'card', last4: '7890', openingBalance: '0', openingDate: '2026-01-01' });
    await syncAlerts({ store, client, since: '2026-03-01', now: c.now, sleep: c.sleep });
    const [row] = (await readQueue(store)).rows;
    expect(row.accountId).toBe(card.id);
    await expect(acceptItems(store, [row.item.id])).rejects.toThrow(/amount in BDT/);
    await editItems(store, { [row.item.id]: { amount: '1,950.00' } });
    await acceptItems(store, [row.item.id]);
    expect((await readLedger(store)).ledger.transactions[0]).toMatchObject({ amountMinor: 195000, sourceRef: 'm-usd' });
  });

  it('flags a likely duplicate of a manual transaction and applies rules as suggestions', async () => {
    const { store } = await seeded();
    const acct = (await readLedger(store)).ledger.accounts.find((a) => a.last4 === '5678')!;
    await addTransaction(store, { type: 'expense', date: '2026-03-15', accountId: acct.id, amount: '1,350', payee: 'demo grocers', categoryId: 'cat-expense-food-and-groceries' } as never);
    await addRule(store, { contains: 'grocers', field: 'payee', categoryId: 'cat-expense-food-and-groceries' });
    const row = (await readQueue(store)).rows.find((r) => r.item.sourceRef === 'm-3')!;
    expect(row.duplicateOf).not.toBeNull();
    expect(row.suggestion).toMatchObject({ categoryId: 'cat-expense-food-and-groceries', because: 'rule' });
  });

  it('a transfer accepted with a receiving own account books two legs', async () => {
    const { store } = await seeded();
    const wallet = await addAccount(store, { name: 'Demo bKash', institution: 'bKash', kind: 'wallet', last4: '', openingBalance: '0', openingDate: '2026-01-01' });
    const brac = (await readLedger(store)).ledger.accounts.find((a) => a.last4 === '4321')!;
    const q = await readQueue(store);
    const city = q.rows.find((r) => r.item.sourceRef === 'm-5')!;
    const result = await acceptItems(store, [city.item.id], { [city.item.id]: { accountId: brac.id, categoryId: TRANSFER_CATEGORY_ID, toAccountId: wallet.id } });
    expect(result).toMatchObject({ accepted: 1, transactions: 2 });
    const legs = (await readLedger(store)).ledger.transactions;
    expect(legs.map((t) => t.direction).sort()).toEqual(['in', 'out']);
    expect(new Set(legs.map((t) => t.transferId)).size).toBe(1);
  });
});

describe('AC-4.7 nothing but parsed fields is kept', () => {
  it('stores no body text, and progress carries counts only', async () => {
    const { client, store, c } = setup(MAILBOX());
    const progress: string[] = [];
    await syncAlerts({ store, client, since: '2026-03-01', now: c.now, sleep: c.sleep, onProgress: (p) => progress.push(JSON.stringify(p)) });
    const events = JSON.stringify((await store.readAll()).events);
    expect(events).not.toContain(MARKER);
    expect(events).not.toContain('DEMO PERSON');
    expect(events).not.toContain('Available');
    expect(events).not.toMatch(/"body"/);
    for (const line of progress) {
      expect(line).not.toContain(MARKER);
      expect(line).not.toMatch(/DEMO|1,000|bKash/);
    }
  });
});
