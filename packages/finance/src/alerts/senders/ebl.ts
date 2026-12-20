/**
 * Eastern Bank (EBL) credit card alerts ("EBL Transaction Alert").
 *
 * Layout, in this parser's words (no real values): an HTML table of labels
 * and values: Card Number (six digits, stars, four digits), Client Name
 * (never read), Transaction Date as "<a>/<b>/<yyyy> <h>:<mm>:<ss> <AM|PM>",
 * Transaction Amount (with or without decimals), Transaction Currency,
 * Transaction Type, Merchant Name (cut at a fixed width, may end in a
 * terminal number and " BD") and Available Amount (not read).
 *
 * PURCHASE is money out; REFUND is money in; PAYMENT is a payment into the
 * card (seen arriving from MTB) and is suggested as a transfer. Any other
 * type is a warning.
 * An amount in another currency keeps its currency and amount as printed
 * and has no BDT amount until Kuntal enters it from the statement; it is
 * never converted. The date is month/day/year (every alert studied fitted
 * only that reading); one more than three days from the email date is a
 * warning. Every other EBL mail (security notices, OTP,
 * offers, e-statements) is skipped on the subject.
 */

import { amountOf, bodyLines, clock24, cleanMerchant, dhakaDateTime, labelledValues, monthDayNear, visibleTail } from '../text.js';
import type { AlertMessage, ParseResult, SenderParser } from '../types.js';
import { address, failed, one } from './common.js';

const LABEL = 'Eastern Bank card';
const LABELS = ['Card Number', 'Transaction Date', 'Transaction Amount', 'Transaction Currency', 'Transaction Type', 'Merchant Name'];

function parse(message: AlertMessage): ParseResult {
  const values = labelledValues(bodyLines(message.body, message.bodyContentType), LABELS);
  const type = (values.get('transaction type') ?? '').trim().toUpperCase();
  if (!type) return failed(LABEL, message, 'no "Transaction Type" in the known layout');
  if (type !== 'PURCHASE' && type !== 'REFUND' && type !== 'PAYMENT') return failed(LABEL, message, 'a transaction type other than purchase, refund or payment');
  const currency = (values.get('transaction currency') ?? '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return failed(LABEL, message, 'the currency could not be read');
  const rawAmount = (/[\d,]+(?:\.\d+)?/.exec(values.get('transaction amount') ?? '') ?? [])[0];
  if (!rawAmount) return failed(LABEL, message, 'the amount could not be read');
  const amountMinor = currency === 'BDT' ? amountOf(rawAmount) : null;
  if (currency === 'BDT' && amountMinor === null) return failed(LABEL, message, 'the amount could not be read');
  const when = values.get('transaction date') ?? '';
  const d = /(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(when);
  const date = d ? monthDayNear(Number(d[1]), Number(d[2]), Number(d[3]), dhakaDateTime(message.date).date) : null;
  if (!date) return failed(LABEL, message, 'the transaction date is missing or more than three days from the email date');
  const refund = type === 'REFUND';
  const payment = type === 'PAYMENT';
  return one({
    sourceRef: message.id,
    institution: 'ebl',
    accountTail: visibleTail(values.get('card number')),
    accountType: 'card',
    date,
    time: clock24(when.slice(d!.index + d![0].length)),
    amountMinor,
    foreign: currency === 'BDT' ? null : { currency, amount: rawAmount },
    direction: refund || payment ? 'in' : 'out',
    kind: payment ? 'transfer' : refund ? 'income' : 'expense',
    channel: 'card',
    payee: payment ? 'Card payment' : cleanMerchant(values.get('merchant name') ?? ''),
    counterpartTail: null,
    description: payment ? 'Payment received on the card' : refund ? 'Card refund' : 'Card purchase',
  });
}

export const eblParser: SenderParser = {
  id: 'ebl-card',
  institution: 'ebl',
  label: LABEL,
  searchSender: 'ebl-bd.com',
  searchSubject: 'EBL Transaction Alert',
  matches: (from) => address(from).endsWith('@ebl-bd.com'),
  skipSubject: (subject) => (/ebl transaction alert/i.test(subject) ? null : 'not a transaction alert'),
  parse,
};
