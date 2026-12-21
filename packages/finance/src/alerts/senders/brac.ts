/**
 * BRAC Bank (Astha app) alerts.
 *
 * Layouts, in this parser's words (no real values). Every one names the
 * customer's BBL account by a mask whose last four digits show, and none
 * carries a date or time: the email's own timestamp, in Asia/Dhaka, is the
 * transaction time. There is no payee name, only the counterpart's mask.
 * - Plain transfer: "Your BBL A/C: <mask> has been Debited by Tk <amount> and
 *   Credited to A/C: <mask>."
 * - BEFTN: the same opening with "debited" in lower case, then "for <purpose>
 *   to A/C: <mask>."
 * - NPSB: "... has been Debited by Tk <amount> (<note on charges>) for an NPSB
 *   transfer to A/C: <mask> ." over two lines. The amount is booked as printed.
 * - bKash: a different sentence, "Tk <amount> has been transferred from your
 *   BBL A/C : <mask> to BKASH wallet: <wallet number>."
 * - Money in: "... has been Credited by Tk <amount>", not seen in the mail
 *   studied but handled.
 * - Mobile bill ("Mobile Biller Transaction completed successfully"): "...
 *   has been debited by BDT <amount> Bill Payment for Mob No: <number>." An
 *   expense; the phone number is never kept.
 * A second sentence gives the balance after it; it is not read.
 *
 * Subjects: anything that reports success is read (an unknown wording then
 * becomes a warning, never a guess); logins, beneficiaries, password and
 * account notices and failures are skipped on the subject.
 */

import { amountOf, bodyLines, dhakaDateTime, visibleTail } from '../text.js';
import type { AlertMessage, AlertRow, ParseResult, SenderParser } from '../types.js';
import { address, failed, joined, one } from './common.js';

const LABEL = 'BRAC Bank';
const NOT_A_TRANSACTION = /login|beneficiary|password|created|failed|activat/i;
const AMOUNT = '([\\d,]+(?:\\.\\d+)?)';
const MASK = '([\\dX*#]+)';

const DEBIT = new RegExp(`A\\/C\\s*:?\\s*${MASK}\\s+has been Debited by (?:Tk|BDT)\\.?\\s*${AMOUNT}`, 'i');
const CREDIT = new RegExp(`A\\/C\\s*:?\\s*${MASK}\\s+has been Credited by (?:Tk|BDT)\\.?\\s*${AMOUNT}`, 'i');
const MOBILE_BILL = /\bBill Payment for Mob(?:ile)?\.?\s*No\b/i;
const WALLET = new RegExp(`Tk\\.?\\s*${AMOUNT}\\s+has been transferred from your BBL A\\/C\\s*:?\\s*${MASK}\\s+to\\s+(bKash|Nagad|Rocket)\\s+wallet\\s*:?\\s*${MASK}`, 'i');
const COUNTERPART = new RegExp(`\\bto\\s+A\\/C\\s*:?\\s*${MASK}`, 'i');

function walletName(text: string): string {
  const t = text.toLowerCase();
  return t === 'bkash' ? 'bKash' : t[0].toUpperCase() + t.slice(1);
}

function parse(message: AlertMessage): ParseResult {
  const text = joined(bodyLines(message.body, message.bodyContentType));
  const { date, time } = dhakaDateTime(message.date);
  const base = { sourceRef: message.id, institution: 'brac' as const, accountType: 'bank' as const, date, time, foreign: null };

  const wallet = WALLET.exec(text);
  if (wallet) {
    const amountMinor = amountOf(wallet[1]);
    const accountTail = visibleTail(wallet[2]);
    if (amountMinor === null || !accountTail) return failed(LABEL, message, 'the amount or account of the wallet transfer could not be read');
    const name = walletName(wallet[3]);
    return one({
      ...base,
      accountTail,
      amountMinor,
      direction: 'out',
      kind: 'transfer',
      channel: 'wallet',
      payee: name,
      counterpartTail: visibleTail(wallet[4]),
      description: `Transfer to ${name}`,
    });
  }

  const debit = DEBIT.exec(text);
  const credit = debit ? null : CREDIT.exec(text);
  const hit = debit ?? credit;
  if (!hit) return failed(LABEL, message, 'no "Debited by Tk", "Credited by Tk" or wallet transfer sentence in the known layouts');
  const amountMinor = amountOf(hit[2]);
  if (amountMinor === null) return failed(LABEL, message, 'the amount could not be read');
  const accountTail = visibleTail(hit[1]);
  if (!accountTail) return failed(LABEL, message, 'the account number tail could not be read');
  const channel: AlertRow['channel'] = /\bnpsb\b/i.test(message.subject) ? 'NPSB' : /\bbeftn\b/i.test(message.subject) ? 'BEFTN' : null;
  const counterpart = debit ? COUNTERPART.exec(text.slice(hit.index + hit[0].length)) : null;
  const counterpartTail = counterpart ? visibleTail(counterpart[1]) : null;
  const via = channel ? ` by ${channel}` : '';
  if (debit && MOBILE_BILL.test(text.slice(hit.index + hit[0].length))) {
    return one({
      ...base,
      accountTail,
      amountMinor,
      direction: 'out',
      kind: 'expense',
      channel,
      payee: 'Mobile bill',
      counterpartTail: null,
      description: 'Mobile bill payment',
    });
  }
  return one({
    ...base,
    accountTail,
    amountMinor,
    direction: debit ? 'out' : 'in',
    kind: debit ? 'expense' : 'income',
    channel,
    payee: '',
    counterpartTail,
    description: debit ? `Transfer${via}${counterpartTail ? ` to A/C ending ${counterpartTail}` : ''}` : `Money in${via}`,
  });
}

export const bracParser: SenderParser = {
  id: 'brac-astha',
  institution: 'brac',
  label: LABEL,
  searchSender: 'astha@bracbank.com',
  matches: (from) => address(from) === 'astha@bracbank.com',
  skipSubject: (subject) => (NOT_A_TRANSACTION.test(subject) || !/success/i.test(subject) ? 'not a transaction alert' : null),
  parse,
};
