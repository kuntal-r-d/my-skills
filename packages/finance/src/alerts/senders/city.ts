/**
 * City Bank (Citytouch) alerts.
 *
 * Layout, in this parser's words (no real values): labels and values, on
 * one line ("Label | value") or on consecutive lines.
 * - Transfers open "You have transferred BDT <amount> to <masked>"; labels
 *   Transaction Type, Transferred Amount, Service Charge, VAT, Grand Total
 *   (or Total Amount), From Account/Card, To Account or Beneficiary Wallet
 *   Number, and Date & Time (or Date and Time).
 * - "Payment through Citytouch" opens "You made a BDT <amount> Payment",
 *   then the biller's lines (not read), and labels Amount, Service Charge,
 *   VAT, Total Amount, From Account Number and Date & Time.
 * Dates come as "yyyy-mm-dd hh:mm:ss" or "dd-Mon-yyyy hh:mm AM". Remarks are
 * free text and are not read.
 *
 * One alert can give two rows: the transferred amount, and the service
 * charge plus VAT as a separate fee, so fees show up as spending. The fee
 * row's sourceRef is the message id with "#fee".
 *
 * Subjects that are transactions start "You made a" (Fund Transfer, Wallet
 * Transfer, Mobile Wallet Transfer, Payment through Citytouch). TPIN, PIN,
 * card activation and new beneficiary mails are skipped on the subject.
 */

import { amountOf, bodyLines, clock24, dayMonYear, dhakaDateTime, labelledValues, visibleTail } from '../text.js';
import type { AlertMessage, AlertRow, ParseOutcome, ParseResult, SenderParser } from '../types.js';
import { address, failed } from './common.js';

const LABEL = 'City Bank';
const LABELS = [
  'Transaction Type',
  'Transferred Amount',
  'Amount',
  'Service Charge',
  'VAT',
  'Grand Total',
  'Total Amount',
  'From Account/Card',
  'From Account Number',
  'To Account',
  'Beneficiary Wallet Number',
  'Date & Time',
  'Date and Time',
];

const WALLET = /bkash|nagad|rocket|wallet/i;

function parse(message: AlertMessage): ParseResult {
  const lines = bodyLines(message.body, message.bodyContentType);
  const values = labelledValues(lines, LABELS);
  const amountMinor = amountOf(values.get('transferred amount') ?? values.get('amount'));
  if (amountMinor === null) return failed(LABEL, message, 'no "Transferred Amount" or "Amount" in the known layouts');
  const when = values.get('date & time') ?? values.get('date and time') ?? '';
  const iso = /(\d{4})-(\d{2})-(\d{2})/.exec(when);
  const printed = iso ? { date: `${iso[1]}-${iso[2]}-${iso[3]}`, time: clock24(when.slice(iso.index + iso[0].length)) } : dayMonYear(when);
  const date = printed?.date ?? dhakaDateTime(message.date).date;
  const time = printed ? printed.time : dhakaDateTime(message.date).time;
  const d = printed;
  const type = values.get('transaction type') ?? '';
  const wallet = WALLET.test(type) || WALLET.test(message.subject) || values.has('beneficiary wallet number');
  const payment = /payment/i.test(message.subject) || /payment/i.test(type);
  const accountTail = visibleTail(values.get('from account/card') ?? values.get('from account number'));
  const counterpartTail = visibleTail(values.get('beneficiary wallet number') ?? values.get('to account'));
  const walletName = /nagad/i.test(type) ? 'Nagad' : /rocket/i.test(type) ? 'Rocket' : 'bKash';

  const main: AlertRow = {
    sourceRef: message.id,
    institution: 'city',
    accountTail,
    accountType: null,
    date,
    time,
    amountMinor,
    foreign: null,
    direction: 'out',
    kind: wallet ? 'transfer' : 'expense',
    channel: wallet ? 'wallet' : null,
    payee: wallet ? walletName : '',
    counterpartTail,
    description: wallet ? `Transfer to ${walletName}` : payment ? 'Payment through Citytouch' : `Fund transfer${counterpartTail ? ` to ending ${counterpartTail}` : ''}`,
  };
  const out: ParseOutcome = { transactions: [main], warnings: [] };
  if (!d) out.warnings.push(`${LABEL}: no "Date & Time" in the alert; the email's time was used (Gmail message ${message.id})`);

  const charge = amountOf(values.get('service charge')) ?? 0;
  const vat = amountOf(values.get('vat')) ?? 0;
  if (charge + vat > 0) {
    out.transactions.push({
      ...main,
      sourceRef: `${message.id}#fee`,
      amountMinor: charge + vat,
      kind: 'fee',
      channel: null,
      payee: 'City Bank',
      counterpartTail: null,
      description: 'Service charge and VAT',
    });
  }
  const total = amountOf(values.get('grand total') ?? values.get('total amount'));
  if (total !== null && total !== amountMinor + charge + vat) {
    out.warnings.push(`${LABEL}: the total does not equal amount plus charge plus VAT (Gmail message ${message.id})`);
  }
  return out;
}

export const cityParser: SenderParser = {
  id: 'city-citytouch',
  institution: 'city',
  label: LABEL,
  searchSender: 'citytouch@thecitybank.com',
  matches: (from) => address(from) === 'citytouch@thecitybank.com',
  skipSubject: (subject) => (/^\s*you made a\b/i.test(subject) ? null : 'not a transaction alert'),
  parse,
};
