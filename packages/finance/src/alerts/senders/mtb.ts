/**
 * Mutual Trust Bank (MTB Neo) alerts.
 *
 * Layout, in this parser's words (no real values): "Label : value" pairs,
 * one per line or spread over a table. The labels used: Transaction type,
 * From account number (three digits, stars, three digits), To account
 * number or To card number, Bank, Amount transferred (sometimes with
 * "(BDT)" in the label) written "BDT. <amount>", and Transaction date and
 * time as "<a>/<b>/<yyyy> <h>:<mm>:<ss> <AM|PM>" with day and month not
 * zero-padded and in an order the layout does not state. The date is read
 * as day/month or month/day, whichever is within a day of the email's own
 * date; if that does not settle it, the alert is a warning.
 *
 * The known types are all transfers between own accounts or cards:
 * "Transfer to bKash Account", "Other Bank Credit Card Payment", "Card Bill
 * Payment" and "Other Bank Fund Transfer Through NPSB" (which names the
 * receiving bank). Any other type is a warning. Names of account holders
 * are never read. Verification, PIN and OTP mails and the credit card
 * e-statements (round 5) are skipped on the subject.
 */

import { amountOf, bodyLines, clock24, dhakaDateTime, labelledValues, monthDayNear, visibleTail } from '../text.js';
import type { AlertMessage, ParseResult, SenderParser } from '../types.js';
import { address, failed, one } from './common.js';

const LABEL = 'Mutual Trust Bank';
const LABELS = [
  'Transaction type',
  'From account number',
  'To account number',
  'To card number',
  'Bank',
  'Amount transferred (BDT)',
  'Amount transferred',
  'Transaction date and time',
];

interface Kind {
  test: RegExp;
  payee: (bank: string | undefined) => string;
  description: string;
  channel: 'wallet' | 'NPSB' | null;
}

const KINDS: Kind[] = [
  { test: /^transfer to bkash/i, payee: () => 'bKash', description: 'Transfer to bKash', channel: 'wallet' },
  { test: /^other bank credit card payment/i, payee: (bank) => `${titleCase(bank) || 'Other bank'} card`, description: 'Credit card payment to another bank', channel: null },
  { test: /^card bill payment/i, payee: () => 'MTB card', description: 'MTB card bill payment', channel: null },
  { test: /^other bank fund transfer through npsb/i, payee: (bank) => titleCase(bank) || 'Other bank', description: 'Transfer to another bank by NPSB', channel: 'NPSB' },
];

function titleCase(text: string | undefined): string {
  if (!text) return '';
  return text
    .replace(/\b(PLC|LTD|LIMITED)\.?$/i, '')
    .trim()
    .toLowerCase()
    .replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

function parse(message: AlertMessage): ParseResult {
  const values = labelledValues(bodyLines(message.body, message.bodyContentType), LABELS);
  const type = values.get('transaction type');
  if (!type) return failed(LABEL, message, 'no "Transaction type" in the known layout');
  const kind = KINDS.find((k) => k.test.test(type));
  if (!kind) return failed(LABEL, message, 'a transaction type the parser does not know');
  const amountMinor = amountOf(values.get('amount transferred (bdt)') ?? values.get('amount transferred'));
  if (amountMinor === null) return failed(LABEL, message, 'the amount could not be read');
  const when = values.get('transaction date and time') ?? '';
  const d = /(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(when);
  const emailDay = dhakaDateTime(message.date).date;
  const date = d ? monthDayNear(Number(d[1]), Number(d[2]), Number(d[3]), emailDay) : null;
  if (!date) return failed(LABEL, message, 'the transaction date is missing or more than three days from the email date');
  const accountTail = visibleTail(values.get('from account number'));
  return one({
    sourceRef: message.id,
    institution: 'mtb',
    accountTail,
    accountType: 'bank',
    date,
    time: clock24(when.slice(d!.index + d![0].length)),
    amountMinor,
    foreign: null,
    direction: 'out',
    kind: 'transfer',
    channel: kind.channel,
    payee: kind.payee(values.get('bank')),
    counterpartTail: visibleTail(values.get('to card number') ?? values.get('to account number')),
    description: kind.description,
  });
}

export const mtbParser: SenderParser = {
  id: 'mtb',
  institution: 'mtb',
  label: LABEL,
  searchSender: 'adc.admin@mutualtrustbank.com',
  matches: (from) => address(from) === 'adc.admin@mutualtrustbank.com',
  skipSubject: (subject) => (/statement/i.test(subject) ? 'a statement, read in round 5' : null),
  parse,
};
