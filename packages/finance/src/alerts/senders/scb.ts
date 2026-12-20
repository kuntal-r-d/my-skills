/**
 * Standard Chartered alerts ("Standard Chartered Transaction Alert").
 *
 * Layout, in this parser's words (no real values): an HTML note whose first
 * line is "Alerts", then a header line with the month name, day, year and a
 * 12-hour time, then one sentence:
 * - bank debit: "BDT <amount> was debited from Acc. ending <x's and four
 *   digits> on <DD-Mon-YY>", then the available balance;
 * - bank credit: "BDT <amount> was deposited to Account ending <...> on
 *   <DD-Mon-YY>";
 * - credit card: "<A local transaction | A local e-transaction | An
 *   international e-transaction <word> to | An <word> transaction <word> to>
 *   BDT <amount> was made using your card ending with <four digits> at
 *   <merchant> on <DD-Mon-YY>", then the available credit limit. The amount
 *   is always printed in BDT; the international wordings are flagged so the
 *   statement can confirm the converted figure. The merchant is cut at a
 *   fixed width and can run into a terminal or phone number and a trailing
 *   " BD"; both are trimmed.
 * Amounts come with or without thousand separators. The date is taken from
 * the sentence; the time from the header line when its date agrees. Any other
 * sentence is a warning, never a guess.
 */

import { amountOf, bodyLines, clock24, cleanMerchant, dhakaDateTime, isoDate, monthNumber } from '../text.js';
import type { AlertMessage, AlertRow, ParseResult, SenderParser } from '../types.js';
import { address, failed, joined, one } from './common.js';

const LABEL = 'Standard Chartered';
const NUM = '([\\d,]+(?:\\.\\d+)?)';
const DATE = '(\\d{1,2})-([A-Za-z]{3})-(\\d{2,4})';
const CASA_DEBIT = new RegExp(`BDT\\s*${NUM}\\s+was debited from Acc(?:ount|\\.)?\\s+ending\\s+[xX*#]*(\\d{4})\\s+on\\s+${DATE}`, 'i');
const CASA_CREDIT = new RegExp(`BDT\\s*${NUM}\\s+was deposited to Acc(?:ount|\\.)?\\s+ending\\s+[xX*#]*(\\d{4})\\s+on\\s+${DATE}`, 'i');
const CARD = new RegExp(`\\bAn?\\s+((?:[\\w-]+\\s+){0,2}?)(e-)?transaction\\b\\s*((?:[\\w-]+\\s+)?to\\s+|of\\s+)([A-Z]{3})\\s*${NUM}\\s+was made using your card ending with\\s+(\\d{4})\\s+at\\s+(.+?)\\s+on\\s+${DATE}`, 'i');
const HEADER = /\b([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4}),?\s+(\d{1,2}:\d{2}\s*[AP]M)\b/i;

function sentenceDate(day: string, mon: string, year: string): string | null {
  const m = monthNumber(mon);
  if (m === null) return null;
  const y = year.length === 2 ? 2000 + Number(year) : Number(year);
  return isoDate(y, m, Number(day));
}

function headerTime(lines: readonly string[], date: string): string | null {
  for (const line of lines.slice(0, 6)) {
    const h = HEADER.exec(line);
    if (!h) continue;
    const m = monthNumber(h[1]);
    if (m !== null && isoDate(Number(h[3]), m, Number(h[2])) === date) return clock24(h[4]);
  }
  return null;
}

function parse(message: AlertMessage): ParseResult {
  const lines = bodyLines(message.body, message.bodyContentType);
  const text = joined(lines);
  const base = (date: string): Pick<AlertRow, 'sourceRef' | 'institution' | 'date' | 'time'> => ({
    sourceRef: message.id,
    institution: 'scb',
    date,
    time: headerTime(lines, date) ?? (dhakaDateTime(message.date).date === date ? dhakaDateTime(message.date).time : null),
  });

  const debit = CASA_DEBIT.exec(text);
  const credit = debit ? null : CASA_CREDIT.exec(text);
  const casa = debit ?? credit;
  if (casa) {
    const date = sentenceDate(casa[3], casa[4], casa[5]);
    const amountMinor = amountOf(casa[1]);
    if (!date || amountMinor === null) return failed(LABEL, message, 'the date or amount of the account alert could not be read');
    return one({
      ...base(date),
      accountTail: casa[2],
      accountType: 'bank',
      amountMinor,
      foreign: null,
      direction: debit ? 'out' : 'in',
      kind: debit ? 'expense' : 'income',
      channel: null,
      payee: '',
      counterpartTail: null,
      description: debit ? 'Account debit' : 'Account deposit',
    });
  }

  const card = CARD.exec(text);
  if (card) {
    const date = sentenceDate(card[8], card[9], card[10]);
    if (!date) return failed(LABEL, message, 'the date of the card alert could not be read');
    const currency = card[4].toUpperCase();
    const amountMinor = currency === 'BDT' ? amountOf(card[5]) : null;
    if (currency === 'BDT' && amountMinor === null) return failed(LABEL, message, 'the amount of the card alert could not be read');
    const wording = card[1].trim().toLowerCase();
    const converted = /\bto\s+$/i.test(card[3]);
    const international = wording.includes('international') || (converted && wording !== 'local');
    if (wording !== '' && wording !== 'local' && !international) return failed(LABEL, message, 'a card alert worded differently from the known layouts');
    return {
      transactions: [
        {
          ...base(date),
          accountTail: card[6],
          accountType: 'card',
          amountMinor,
          foreign: currency === 'BDT' ? null : { currency, amount: card[5] },
          direction: 'out',
          kind: 'expense',
          channel: 'card',
          payee: cleanMerchant(card[7]),
          counterpartTail: null,
          description: international ? 'Card purchase, international (BDT as converted by the bank)' : `Card purchase (local ${card[2] ? 'e-transaction' : 'transaction'})`,
        },
      ],
      warnings: international ? [`${LABEL}: an international card purchase; check the BDT amount against the statement (Gmail message ${message.id})`] : [],
    };
  }

  if (/card ending/i.test(text)) return failed(LABEL, message, 'a card alert worded differently from the known layouts');
  return failed(LABEL, message, 'no debit, deposit or card sentence in the known layout');
}

export const scbParser: SenderParser = {
  id: 'scb',
  institution: 'scb',
  label: LABEL,
  searchSender: 'SMSBanking.BD@sc.com',
  matches: (from) => address(from) === 'smsbanking.bd@sc.com',
  searchSubject: 'Transaction Alert',
  skipSubject: (subject) => (/transaction alert/i.test(subject) && !/prestatement/i.test(subject) ? null : 'not a transaction alert'),
  parse,
};
