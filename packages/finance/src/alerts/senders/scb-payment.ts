/**
 * Standard Chartered online banking confirmations of a credit card payment
 * (`ibanking.bangladesh@sc.com`, subject "Credit Card Payment Confirmation").
 *
 * Layout, in this parser's words (no real values): an HTML note addressed to
 * the customer by name and relationship number (neither is read), a sentence
 * saying the card payment request was processed, then a table of label and
 * value: Payment Currency, Debit Account Number (x's and the last four
 * digits), Card Number (x's and the last four digits), Debit Account
 * Currency, Pay Ref, Debit Amount, Exchange Rate, Reference No, Card Holder
 * Name (never read) and Transaction Amount. There is no date or time: the
 * email's own timestamp, in Asia/Dhaka, is the payment time.
 *
 * A card payment is a transfer from the bank account to the card. Only a
 * BDT debit from a BDT account is read; any other currency is a warning.
 *
 * The same payment also reaches the account as an ordinary "debited from
 * Acc." alert from the bank's alert sender. The review queue pairs the two
 * (same account, day and amount) so only one of them is booked.
 */

import { amountOf, bodyLines, dhakaDateTime, labelledValues, visibleTail } from '../text.js';
import type { AlertMessage, ParseResult, SenderParser } from '../types.js';
import { address, failed, one } from './common.js';

const LABEL = 'Standard Chartered card payment';
const LABELS = ['Payment Currency', 'Debit Account Number', 'Card Number', 'Debit Account Currency', 'Debit Amount', 'Transaction Amount'];

function parse(message: AlertMessage): ParseResult {
  const lines = bodyLines(message.body, message.bodyContentType);
  if (!lines.some((l) => /credit card payment has been processed/i.test(l))) {
    return failed(LABEL, message, 'no "Credit Card Payment has been processed" sentence in the known layout');
  }
  const values = labelledValues(lines, LABELS);
  const currencies = [values.get('payment currency'), values.get('debit account currency')].map((c) => (c ?? '').trim().toUpperCase());
  if (currencies.some((c) => c !== 'BDT')) return failed(LABEL, message, 'a card payment in a currency other than BDT');
  const amountMinor = amountOf(values.get('debit amount') ?? values.get('transaction amount'));
  if (amountMinor === null) return failed(LABEL, message, 'the amount could not be read');
  const accountTail = visibleTail(values.get('debit account number'));
  if (!accountTail) return failed(LABEL, message, 'the debit account number tail could not be read');
  const { date, time } = dhakaDateTime(message.date);
  return one({
    sourceRef: message.id,
    institution: 'scb',
    accountTail,
    accountType: 'bank',
    date,
    time,
    amountMinor,
    foreign: null,
    direction: 'out',
    kind: 'transfer',
    channel: null,
    payee: 'Standard Chartered card',
    counterpartTail: visibleTail(values.get('card number')),
    description: 'Credit card payment',
  });
}

export const scbPaymentParser: SenderParser = {
  id: 'scb-card-payment',
  institution: 'scb',
  label: LABEL,
  searchSender: 'ibanking.bangladesh@sc.com',
  searchSubject: 'Payment Confirmation',
  matches: (from) => address(from) === 'ibanking.bangladesh@sc.com',
  skipSubject: (subject) => (/credit card payment confirmation/i.test(subject) ? null : 'not a card payment confirmation'),
  parse,
};
