/**
 * City Bank account alerts from noreply@citybankplc.com (the sender of the
 * monthly e-statements, which are left for round 5).
 *
 * Layouts, in this parser's words (no real values):
 * - Money in. Subject "BDT <amount> Deposited to A/C <mask with the last
 *   three digits>". The HTML body opens "You <verb> BDT <amount> as
 *   <a word or two>", then labels on their own lines: Account (the mask and
 *   the account's product name), Date as "dd-MON-yyyy hh:mm AM", Amount, and
 *   Available Balance (not read).
 * - Money out. Subject "BDT <amount> Withdrawn from Your Account Ending in
 *   **<four digits>". The text part search_mail returns only asks for an
 *   HTML reader, so the row is read from the subject, dated by the email's
 *   own time in Asia/Dhaka.
 * The amount and account always come from the subject; a body amount that
 * disagrees is a warning. Every other mail from this sender (statements,
 * greetings, card notices, Bangla-language notices) is skipped on the subject.
 */

import { amountOf, bodyLines, dayMonYear, dhakaDateTime, labelledValues, visibleTail } from '../text.js';
import type { AlertMessage, ParseResult, SenderParser } from '../types.js';
import { address, failed } from './common.js';

const LABEL = 'City Bank account';
const DEPOSIT = /BDT\s*([\d,]+(?:\.\d+)?)\s+Deposited to A\/C\s*([\dX*#]+)/i;
const WITHDRAWN = /BDT\s*([\d,]+(?:\.\d+)?)\s+Withdrawn from Your Account Ending in\s*([\dX*#]+)/i;

function parse(message: AlertMessage): ParseResult {
  const deposit = DEPOSIT.exec(message.subject);
  const withdrawn = deposit ? null : WITHDRAWN.exec(message.subject);
  const hit = deposit ?? withdrawn;
  if (!hit) return failed(LABEL, message, 'a subject outside the known deposit and withdrawal layouts');
  const amountMinor = amountOf(hit[1]);
  const accountTail = visibleTail(hit[2]);
  if (amountMinor === null || !accountTail) return failed(LABEL, message, 'the amount or account in the subject could not be read');

  const warnings: string[] = [];
  const emailTime = dhakaDateTime(message.date);
  let date = emailTime.date;
  let time: string | null = emailTime.time;
  let reason = '';
  if (deposit) {
    const lines = bodyLines(message.body, message.bodyContentType);
    const values = labelledValues(lines, ['Date', 'Amount', 'Available Balance', 'Account']);
    const printed = dayMonYear(values.get('date') ?? '');
    if (printed) {
      date = printed.date;
      time = printed.time;
    }
    const bodyAmount = amountOf(values.get('amount'));
    if (bodyAmount !== null && bodyAmount !== amountMinor) warnings.push(`${LABEL}: the body amount differs from the subject (Gmail message ${message.id})`);
    // "You <verb> BDT <amount> as <reason>": the reason is the bank's own word for the credit.
    const opening = lines.find((l) => /^You\s+\w+\s+BDT\b/i.test(l)) ?? '';
    const as = /\bas\s+([A-Za-z][A-Za-z ]{0,30})$/i.exec(opening.replace(/[.\s]+$/, ''));
    reason = as ? as[1].trim() : '';
  }
  return {
    transactions: [
      {
        sourceRef: message.id,
        institution: 'city',
        accountTail,
        accountType: 'bank',
        date,
        time,
        amountMinor,
        foreign: null,
        direction: deposit ? 'in' : 'out',
        kind: deposit ? 'income' : 'expense',
        channel: null,
        payee: '',
        counterpartTail: null,
        description: deposit ? `Deposit${reason ? ` (${reason})` : ''}` : 'Withdrawal',
      },
    ],
    warnings,
  };
}

export const cityAccountParser: SenderParser = {
  id: 'city-account',
  institution: 'city',
  label: LABEL,
  searchSender: 'noreply@citybankplc.com',
  matches: (from) => address(from) === 'noreply@citybankplc.com',
  skipSubject: (subject) => (DEPOSIT.test(subject) || WITHDRAWN.test(subject) ? null : 'not a transaction alert'),
  parse,
};
