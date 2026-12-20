/**
 * Shared pieces of the sender parsers.
 */

import type { AlertMessage, AlertRow, ParseOutcome } from '../types.js';

/** A warning names the sender and the Gmail message id, and never quotes the body. */
export function warn(label: string, message: AlertMessage, what: string): string {
  return `${label}: ${what} (Gmail message ${message.id})`;
}

export function failed(label: string, message: AlertMessage, what: string): ParseOutcome {
  return { transactions: [], warnings: [warn(label, message, what)] };
}

export function one(row: AlertRow, warnings: string[] = []): ParseOutcome {
  return { transactions: [row], warnings };
}

/** The address inside a From value ("Bank <alerts@bank.example>" or the bare address), lower case. */
export function address(from: string): string {
  const m = /<([^>]+)>/.exec(from);
  return (m ? m[1] : from).trim().toLowerCase();
}

/** All lines joined, for sentence patterns that may wrap. */
export function joined(lines: readonly string[]): string {
  return lines.join(' ').replace(/\s+/g, ' ');
}
