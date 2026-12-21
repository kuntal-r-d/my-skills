/**
 * What an alert parser reads and what it gives back.
 */

import type { Minor } from '../money.js';
import type { Channel, Direction } from '../ledger/model.js';

/** One email as search_mail returns it; the body is held in memory only. */
export interface AlertMessage {
  /** The Gmail message id (account-qualified); it becomes the row's sourceRef. */
  id: string;
  from: string;
  subject: string;
  /** ISO-8601 UTC. */
  date: string;
  body: string;
  bodyContentType?: string;
}

/** Banks, and `upension`: the National Pension Authority's Universal Pension receipts. */
export const INSTITUTIONS = ['brac', 'scb', 'mtb', 'city', 'ebl', 'upension'] as const;
export type Institution = (typeof INSTITUTIONS)[number];

/** What the row most likely is; the review screen turns it into a category. */
export type AlertKind = 'expense' | 'income' | 'transfer' | 'fee';

export interface AlertRow {
  /** sourceRef: the message id, with a suffix when one message gives several rows. */
  sourceRef: string;
  institution: Institution;
  /** The visible tail (3 or 4 digits) of the account or card number, when printed. */
  accountTail: string | null;
  accountType: 'bank' | 'card' | null;
  /** Asia/Dhaka calendar date. */
  date: string;
  time: string | null;
  /** In BDT minor units; null when the alert is in another currency (see `foreign`). */
  amountMinor: Minor | null;
  /** A non-BDT amount as printed, never converted. */
  foreign: { currency: string; amount: string } | null;
  direction: Direction;
  kind: AlertKind;
  channel: Channel | null;
  /** Merchant, or a short name for the counterpart; never a person's name or a full number. */
  payee: string;
  /** The visible tail of the receiving account, card or wallet, when printed (to spot own-account transfers). */
  counterpartTail: string | null;
  /** A short description in the parser's own words, e.g. "Transfer to bKash". */
  description: string;
}

export interface ParseOutcome {
  transactions: AlertRow[];
  warnings: string[];
}

export type ParseResult = ParseOutcome | { skip: string };

export function isSkip(result: ParseResult): result is { skip: string } {
  return 'skip' in result;
}

export interface SenderParser {
  /** A stable id, also the syncCursor id suffix. */
  id: string;
  institution: Institution;
  label: string;
  /** What search_mail's `sender` filter is given. */
  searchSender: string;
  /** An optional search_mail `subject` filter, so mail that is never an alert is not fetched. */
  searchSubject?: string;
  /** True when this parser owns the message. */
  matches(from: string): boolean;
  /** A reason to skip on the subject alone, before the body is read; null to read it. */
  skipSubject(subject: string): string | null;
  parse(message: AlertMessage): ParseResult;
}
