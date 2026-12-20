/**
 * Mutual Trust Bank credit card alerts from
 * noreply.transaction@mutualtrustbank.com ("MTB Card Transaction
 * Alert(Purchase)" and "(Reversal)").
 *
 * Layout, in this parser's words (no real values): an HTML note whose labels
 * and values sit on consecutive lines: Transaction Date & Time as
 * "dd-MON-yyyy hh:mm" (24-hour), Transaction Type (Purchase or Reversal),
 * Transaction Amount as "<currency> <amount>", Merchant Name (the merchant on
 * the first line, then location lines that are not read), Card No. (six
 * digits, stars, four digits) and Available Balance (not read). The
 * cardholder's name in the greeting is never read.
 *
 * A purchase is money out; a reversal is money back in. Any other type is a
 * warning. An amount in another currency keeps its currency and amount as
 * printed and waits for Kuntal to enter the BDT amount; it is never
 * converted. One-time-password mails from this sender are skipped on the
 * subject.
 */

import { amountOf, bodyLines, cleanMerchant, dayMonYear, labelledValues, visibleTail } from '../text.js';
import type { AlertMessage, ParseResult, SenderParser } from '../types.js';
import { address, failed, one } from './common.js';

const LABEL = 'Mutual Trust Bank card';
const LABELS = ['Transaction Date & Time', 'Transaction Type', 'Transaction Amount', 'Merchant Name', 'Card No.', 'Available Balance'];

function parse(message: AlertMessage): ParseResult {
  const values = labelledValues(bodyLines(message.body, message.bodyContentType), LABELS);
  const type = (values.get('transaction type') ?? '').trim().toLowerCase();
  if (!type) return failed(LABEL, message, 'no "Transaction Type" in the known layout');
  if (type !== 'purchase' && type !== 'reversal') return failed(LABEL, message, 'a transaction type other than purchase or reversal');
  const printed = dayMonYear(values.get('transaction date & time') ?? '');
  if (!printed) return failed(LABEL, message, 'the transaction date could not be read');
  const amount = /^([A-Z]{3})\.?\s*([\d,]+(?:\.\d+)?)/i.exec((values.get('transaction amount') ?? '').trim());
  if (!amount) return failed(LABEL, message, 'the amount could not be read');
  const currency = amount[1].toUpperCase();
  const amountMinor = currency === 'BDT' ? amountOf(amount[2]) : null;
  if (currency === 'BDT' && amountMinor === null) return failed(LABEL, message, 'the amount could not be read');
  const reversal = type === 'reversal';
  return one({
    sourceRef: message.id,
    institution: 'mtb',
    accountTail: visibleTail(values.get('card no.')),
    accountType: 'card',
    date: printed.date,
    time: printed.time,
    amountMinor,
    foreign: currency === 'BDT' ? null : { currency, amount: amount[2] },
    direction: reversal ? 'in' : 'out',
    kind: reversal ? 'income' : 'expense',
    channel: 'card',
    payee: cleanMerchant(values.get('merchant name') ?? ''),
    counterpartTail: null,
    description: reversal ? 'Card reversal' : 'Card purchase',
  });
}

export const mtbCardParser: SenderParser = {
  id: 'mtb-card',
  institution: 'mtb',
  label: LABEL,
  searchSender: 'noreply.transaction@mutualtrustbank.com',
  searchSubject: 'Transaction Alert',
  matches: (from) => address(from) === 'noreply.transaction@mutualtrustbank.com',
  skipSubject: (subject) => (/card transaction alert/i.test(subject) ? null : 'not a transaction alert'),
  parse,
};
