/**
 * BRAC Bank debit card alerts (`noreply@bracbank.com`, subject "Transaction
 * Alert for your BRAC Bank Debit Card").
 *
 * Layout, in this parser's words (no real values): an HTML note, one
 * sentence: "TK <amount> withdrawn from A/C<mask ending in four digits> on
 * <a>-<b>-<yy> @ <hh:mm> <AM|PM> from <terminal and place>." followed by the
 * balance and the help-line numbers, which are not read. Every alert measured
 * was a cash withdrawal at an ATM or a cash recycling machine (CRM); the
 * same sentence with another kind of terminal is read as a card purchase at
 * that merchant. The date prints day and month in an order the layout does
 * not state, so it is settled against the email's own date; when that does
 * not settle it, the alert is a warning.
 *
 * Debit card spending is an expense on the bank account the card draws on
 * (cash taken out is spent as far as the ledger can see).
 */

import { amountOf, bodyLines, clock24, cleanMerchant, dhakaDateTime, slashDateNear, visibleTail } from '../text.js';
import type { AlertMessage, ParseResult, SenderParser } from '../types.js';
import { address, failed, joined, one } from './common.js';

const LABEL = 'BRAC Bank debit card';
const SENTENCE =
  /\bTK\.?\s*([\d,]+(?:\.\d+)?)\s+withdrawn from\s+A\/C\s*([\dX*#]+)\s+on\s+(\d{1,2})-(\d{1,2})-(\d{2,4})\s*@\s*(\d{1,2}:\d{2}\s*[AP]M)\s+from\s+(.+?)\.\s+(?:Balance|Call)\b/i;
const CASH_TERMINAL = /\b(ATM|CRM)\b/i;

function parse(message: AlertMessage): ParseResult {
  const text = joined(bodyLines(message.body, message.bodyContentType));
  const m = SENTENCE.exec(text);
  if (!m) {
    if (/debit card|withdrawn|purchase/i.test(text)) return failed(LABEL, message, 'a card alert worded differently from the known layout');
    return failed(LABEL, message, 'no "TK ... withdrawn from A/C" sentence in the known layout');
  }
  const amountMinor = amountOf(m[1]);
  if (amountMinor === null) return failed(LABEL, message, 'the amount could not be read');
  const accountTail = visibleTail(m[2]);
  if (!accountTail) return failed(LABEL, message, 'the account number tail could not be read');
  const year = m[5].length === 2 ? 2000 + Number(m[5]) : Number(m[5]);
  const date = slashDateNear(Number(m[3]), Number(m[4]), year, dhakaDateTime(message.date).date);
  if (!date) return failed(LABEL, message, 'the transaction date does not settle against the email date');
  const place = cleanMerchant(m[7]);
  const cash = CASH_TERMINAL.test(m[7]);
  return one({
    sourceRef: message.id,
    institution: 'brac',
    accountTail,
    accountType: 'bank',
    date,
    time: clock24(m[6]),
    amountMinor,
    foreign: null,
    direction: 'out',
    kind: 'expense',
    channel: cash ? 'cash' : 'card',
    payee: cash ? 'Cash withdrawal' : place,
    counterpartTail: null,
    description: cash ? 'Cash withdrawal by debit card' : 'Debit card purchase',
  });
}

export const bracCardParser: SenderParser = {
  id: 'brac-card',
  institution: 'brac',
  label: LABEL,
  searchSender: 'noreply@bracbank.com',
  searchSubject: 'Debit Card',
  matches: (from) => address(from) === 'noreply@bracbank.com',
  skipSubject: (subject) => (/transaction alert/i.test(subject) && /debit card/i.test(subject) ? null : 'not a debit card transaction alert'),
  parse,
};
