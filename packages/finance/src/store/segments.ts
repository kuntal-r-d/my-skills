/**
 * Segment files: JSON Lines, one event per line, written once and never
 * edited. Path under the store root: events/<deviceId>/<YYYY-MM>/<ts>-<seq>.jsonl
 */

import { eventShapeProblem, type FinanceEvent } from './events.js';

/**
 * Largest segment written, in bytes. Under the brief's 1 MiB split rule and
 * under connector-mcp's fetch_file_text ceiling of 1,000,000 characters, so a
 * segment is always read back whole.
 */
export const DEFAULT_MAX_SEGMENT_BYTES = 900_000;

const SEGMENT_NAME = /^(\d{8}T\d{9}Z)-(\d{4,})\.jsonl$/;
const DEVICE_ID = /^[a-z0-9][a-z0-9-]{2,63}$/;
const MONTH = /^\d{4}-\d{2}$/;

export function isDeviceId(value: string): boolean {
  return DEVICE_ID.test(value);
}

export function isMonth(value: string): boolean {
  return MONTH.test(value);
}

export function isSegmentName(name: string): boolean {
  return SEGMENT_NAME.test(name);
}

/** `2026-12-20T14:50:12.345Z` -> `20261220T145012345Z`. */
export function compactTs(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new Error(`not a timestamp: "${iso}"`);
  return d.toISOString().replace(/[-:.]/g, '');
}

export function segmentName(ts: string, seq: number): string {
  return `${compactTs(ts)}-${String(seq).padStart(4, '0')}.jsonl`;
}

/** The YYYY-MM folder a segment named like `20261220T...` belongs in. */
export function monthOfSegment(name: string): string {
  const m = SEGMENT_NAME.exec(name);
  if (!m) throw new Error(`not a segment name: "${name}"`);
  return `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}`;
}

/** Events as JSON Lines, split so no chunk is larger than maxBytes. */
export function encodeSegments(events: readonly FinanceEvent[], maxBytes = DEFAULT_MAX_SEGMENT_BYTES): string[] {
  const chunks: string[] = [];
  let lines: string[] = [];
  let size = 0;
  for (const e of events) {
    const line = `${JSON.stringify(e)}\n`;
    const bytes = Buffer.byteLength(line, 'utf8');
    if (bytes > maxBytes) throw new Error(`event ${e.id} alone is larger than a segment (${bytes} bytes)`);
    if (size + bytes > maxBytes && lines.length) {
      chunks.push(lines.join(''));
      lines = [];
      size = 0;
    }
    lines.push(line);
    size += bytes;
  }
  if (lines.length) chunks.push(lines.join(''));
  return chunks;
}

export interface SegmentWarning {
  file: string;
  line: number;
  message: string;
}

/**
 * Parse one segment. A line that is not JSON or not an event is skipped with
 * a warning naming the file and line; every other line still loads.
 */
export function parseSegment(text: string, file: string): { events: FinanceEvent[]; warnings: SegmentWarning[] } {
  const events: FinanceEvent[] = [];
  const warnings: SegmentWarning[] = [];
  const lines = text.split('\n');
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (line === '') return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      warnings.push({ file, line: index + 1, message: 'not valid JSON (truncated or corrupt line)' });
      return;
    }
    const problem = eventShapeProblem(value);
    if (problem) {
      warnings.push({ file, line: index + 1, message: `not an event: ${problem}` });
      return;
    }
    events.push(value as FinanceEvent);
  });
  return { events, warnings };
}
