/**
 * Universal Pension receipts from the National Pension Authority
 * (`noreply@upension.gov.bd`).
 *
 * The bank that pays the contribution sends no success alert of its own (only
 * a one-time code, which stays skipped), so this receipt is the only record
 * of the payment. Layout, in this parser's words (no real values): an HTML
 * note in Bengali. A greeting line with the member's name (never read), then
 * one sentence saying that the amount the member deposited into the Universal
 * Pension has been received, with the amount in Bengali digits followed by
 * the word for taka, then the authority's signature and a help-desk line.
 * There is no date, time, bank, channel or scheme id in the body: the email's
 * own timestamp, in Asia/Dhaka, is the payment time.
 *
 * Subjects: the receipt subject says the pension money has been received.
 * The installment reminder, the overdue notice and the portal login code are
 * skipped on the subject. Any other subject is read, and if it has no
 * receipt sentence it becomes a warning, never a guessed row.
 *
 * A receipt is a transfer: money leaves the account that funds the pension
 * (a finance setting, never guessed from the bank's code mails) for the
 * Universal Pension account. It is never an expense.
 */

import { amountOf, bodyLines, dhakaDateTime } from '../text.js';
import type { AlertMessage, ParseResult, SenderParser } from '../types.js';
import { address, failed, joined, one } from './common.js';

const LABEL = 'Universal Pension';
export const UPENSION_PAYEE = 'Universal Pension';

// Words used, written without the nukta letters (whose code points vary):
// "গৃহীত" received, "টাকা" taka, "কিস্তি" installment, "অতিবাহিত" passed,
// "লগইন" login, "ওটিপি" OTP.
const RECEIPT_SUBJECT = /টাকা\s*গৃহীত/;
const NOT_A_RECEIPT = /কিস্তি|অতিবাহিত|লগইন|ওটিপি/;
const RECEIPT_SENTENCE = /(\d[\d,]*(?:\.\d+)?)\s*টাকা\s*গৃহীত/;

function parse(message: AlertMessage): ParseResult {
  // bodyLines has already turned Bengali digits into Latin ones.
  const text = joined(bodyLines(message.body, message.bodyContentType));
  const hit = RECEIPT_SENTENCE.exec(text);
  if (!hit) return failed(LABEL, message, 'no "taka received" sentence in the known receipt layout');
  const amountMinor = amountOf(hit[1]);
  if (amountMinor === null) return failed(LABEL, message, 'the amount could not be read');
  const { date, time } = dhakaDateTime(message.date);
  return one({
    sourceRef: message.id,
    institution: 'upension',
    accountTail: null,
    accountType: 'bank',
    date,
    time,
    amountMinor,
    foreign: null,
    direction: 'out',
    kind: 'transfer',
    channel: null,
    payee: UPENSION_PAYEE,
    counterpartTail: null,
    description: 'Universal Pension contribution',
  });
}

export const upensionParser: SenderParser = {
  id: 'upension',
  institution: 'upension',
  label: LABEL,
  searchSender: 'noreply@upension.gov.bd',
  matches: (from) => /@upension\.gov\.bd$/.test(address(from)),
  skipSubject: (subject) => (RECEIPT_SUBJECT.test(subject) ? null : NOT_A_RECEIPT.test(subject) ? 'not a pension receipt' : null),
  parse,
};
