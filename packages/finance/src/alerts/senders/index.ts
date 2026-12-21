/**
 * The configured alert senders, and parseAlert, which hands a message to the
 * parser of its sender.
 */

import { genericSkip } from '../skip.js';
import type { AlertMessage, ParseResult, SenderParser } from '../types.js';
import { bracParser } from './brac.js';
import { bracCardParser } from './brac-card.js';
import { cityParser } from './city.js';
import { cityAccountParser } from './city-account.js';
import { eblParser } from './ebl.js';
import { mtbParser } from './mtb.js';
import { mtbCardParser } from './mtb-card.js';
import { scbParser } from './scb.js';
import { scbPaymentParser } from './scb-payment.js';
import { upensionParser } from './upension.js';

export const SENDER_PARSERS: readonly SenderParser[] = Object.freeze([
  bracParser,
  bracCardParser,
  scbParser,
  scbPaymentParser,
  mtbParser,
  mtbCardParser,
  cityParser,
  cityAccountParser,
  eblParser,
  upensionParser,
]);

export function parserFor(from: string, parsers: readonly SenderParser[] = SENDER_PARSERS): SenderParser | null {
  return parsers.find((p) => p.matches(from)) ?? null;
}

/**
 * parseAlert(message): the rows of one alert, its warnings, or why it is
 * skipped. Subject checks run first, so a skipped mail's body is never read.
 * A parser that throws gives a warning, never a guessed row.
 */
export function parseAlert(message: AlertMessage, parsers: readonly SenderParser[] = SENDER_PARSERS): ParseResult {
  const parser = parserFor(message.from, parsers);
  if (!parser) return { skip: 'not a configured alert sender' };
  const generic = genericSkip(message.subject);
  if (generic) return { skip: generic };
  const own = parser.skipSubject(message.subject);
  if (own) return { skip: own };
  try {
    return parser.parse(message);
  } catch {
    return { transactions: [], warnings: [`${parser.label}: the parser failed on this alert (Gmail message ${message.id})`] };
  }
}
