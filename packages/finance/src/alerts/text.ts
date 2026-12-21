/**
 * Turning an alert email's body into plain lines and reading its values.
 *
 * Bodies are only ever held in memory: nothing here writes, logs or returns
 * a body. Parsers get lines; the sync keeps only what the parsers extract.
 */

import { toMinor, type Minor } from '../money.js';

const BENGALI_ZERO = 0x09e6;

/**
 * Bengali digits (U+09E6 to U+09EF) as Latin 0-9, everything else as it is.
 * Bangladeshi notices print amounts and dates in either script, and some mix
 * them; every parser reads Latin digits after this.
 */
export function latinDigits(text: string): string {
  return text.replace(/[\u09e6-\u09ef]/g, (d) => String(d.charCodeAt(0) - BENGALI_ZERO));
}

const NAMED_ENTITIES: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : whole;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? whole;
  });
}

function looksLikeHtml(body: string): boolean {
  return /<(html|body|table|div|p|br|td|span)\b/i.test(body);
}

/**
 * Plain, trimmed, non-empty lines. HTML loses its style and script blocks
 * and its tags; a table cell boundary becomes " | " so label and value stay
 * on one line; entities are decoded; runs of white space collapse.
 */
export function bodyLines(body: string, contentType?: string): string[] {
  let text = body;
  if (contentType === 'text/html' || looksLikeHtml(text)) {
    text = text
      .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d|table|tbody|thead)\s*>/gi, '\n')
      .replace(/<\/t[dh]\s*>/gi, ' | ')
      .replace(/<[^>]*>/g, ' ');
  }
  return latinDigits(decodeEntities(text))
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/[\s ​]+/g, ' ')
        .replace(/^(\s*\|\s*)+|(\s*\|\s*)+$/g, '')
        .replace(/(\s*\|\s*){2,}/g, ' | ')
        .trim(),
    )
    .filter(Boolean);
}

/**
 * `Label : value` and `Label | value` pairs, whether the value sits on the
 * label's line or on the next line. Keys are lower case with single spaces.
 * The first occurrence of a label wins.
 */
export function labelledValues(lines: readonly string[], labels: readonly string[]): Map<string, string> {
  const wanted = [...labels].sort((a, b) => b.length - a.length).map((l) => ({ key: l.toLowerCase(), re: labelPattern(l) }));
  const out = new Map<string, string>();
  for (let i = 0; i < lines.length; i++) {
    for (const { key, re } of wanted) {
      if (out.has(key)) continue;
      const m = re.exec(lines[i]);
      if (!m) continue;
      // The value may share the line ("Label : value", "Label | : | value") or sit on the
      // next line, with a lone ":" line between them in some tables.
      let value = m[1].replace(/^[\s:|]+/, '').trim();
      for (let j = i + 1; !value && j < lines.length && j <= i + 2; j++) value = lines[j].replace(/^[\s:|]+/, '').trim();
      out.set(key, value);
      break;
    }
  }
  return out;
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function labelPattern(label: string): RegExp {
  const words = label.trim().split(/\s+/).map(escape).join('\\s+');
  return new RegExp(`^${words}(?![A-Za-z0-9])\\s*(?:[:|]\\s*)?(?:[:|]\\s*)?(.*)$`, 'i');
}

/** "BDT. 1,23,456.78", "Tk 1,234", "Tk.12,34,567.00", "#####.##", in Latin or Bengali digits: minor units, or null. */
export function amountOf(text: string | undefined | null): Minor | null {
  if (!text) return null;
  const m = /(\d[\d,]*(?:\.\d+)?)/.exec(latinDigits(text).replace(/\b(BDT|Tk|USD)\.?/gi, ' '));
  if (!m) return null;
  try {
    const minor = toMinor(m[1]);
    return minor > 0 ? minor : null;
  } catch {
    return null;
  }
}

/** The last three or four visible digits of a masked number ("#**1234" gives "1234"; "123*****456" gives "456"). */
export function visibleTail(mask: string | undefined | null): string | null {
  if (!mask) return null;
  const m = /(\d{3,4})\s*$/.exec(latinDigits(mask).trim());
  return m ? m[1] : null;
}

export const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

/** The Asia/Dhaka calendar date and HH:MM of a UTC instant (Dhaka is UTC+6, no daylight saving). */
export function dhakaDateTime(isoUtc: string): { date: string; time: string } {
  const ms = Date.parse(isoUtc);
  if (Number.isNaN(ms)) throw new Error('not an instant');
  const d = new Date(ms + DHAKA_OFFSET_MS).toISOString();
  return { date: d.slice(0, 10), time: d.slice(11, 16) };
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

export function monthNumber(name: string): number | null {
  const i = MONTHS.indexOf(name.slice(0, 3).toLowerCase());
  return i < 0 ? null : i + 1;
}

export function isoDate(year: number, month: number, day: number): string | null {
  if (!(month >= 1 && month <= 12 && day >= 1 && day <= 31)) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCMonth() !== month - 1) return null;
  return d.toISOString().slice(0, 10);
}

function daysApart(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
}

/**
 * A numeric "a/b/yyyy" date whose day and month order is not printed. It is
 * read as day/month or month/day, whichever falls within a day of the email's
 * own Dhaka date; when both or neither do, the answer is null.
 */
export function slashDateNear(a: number, b: number, year: number, emailDate: string): string | null {
  const dmy = isoDate(year, b, a);
  const mdy = isoDate(year, a, b);
  const fits = [dmy, mdy].filter((d): d is string => d !== null && daysApart(d, emailDate) <= 1);
  const unique = [...new Set(fits)];
  return unique.length === 1 ? unique[0] : null;
}

/**
 * A numeric month/day/year date (the order MTB and EBL were measured to use),
 * accepted when it falls within `maxDays` of the email's own Dhaka date.
 */
export function monthDayNear(month: number, day: number, year: number, emailDate: string, maxDays = 3): string | null {
  const d = isoDate(year, month, day);
  return d !== null && daysApart(d, emailDate) <= maxDays ? d : null;
}

/** "05-DEC-2026 10:15 PM" or "05-Dec-2026 22:15" to { date, time }, or null. */
export function dayMonYear(text: string): { date: string; time: string | null } | null {
  const t = latinDigits(text);
  const m = /(\d{1,2})-([A-Za-z]{3,9})-(\d{4})/.exec(t);
  if (!m) return null;
  const month = monthNumber(m[2]);
  const date = month === null ? null : isoDate(Number(m[3]), month, Number(m[1]));
  if (!date) return null;
  return { date, time: clock24(t.slice(m.index + m[0].length)) };
}

/** "02:05:09 PM" or "2:05 pm" or "14:05" to "14:05", or null. */
export function clock24(text: string): string | null {
  const m = /(\d{1,2}):(\d{2})(?::\d{2})?\s*([AP]M)?/i.exec(latinDigits(text));
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  const ampm = m[3]?.toUpperCase();
  if (ampm) {
    if (h < 1 || h > 12) return null;
    if (ampm === 'AM' && h === 12) h = 0;
    if (ampm === 'PM' && h !== 12) h += 12;
  }
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

/** A payee or merchant as printed: fixed-width cut, trailing terminal digits and a trailing " BD" removed. */
export function cleanMerchant(text: string): string {
  const tokens = text.replace(/\s+/g, ' ').trim().split(' ');
  // Drop a trailing country code and trailing tokens that are terminal or phone digits.
  for (;;) {
    const last = tokens[tokens.length - 1];
    if (tokens.length > 1 && last !== undefined && (/^BD\.?$/i.test(last) || /^[\d-]+$/.test(last))) {
      tokens.pop();
      continue;
    }
    // A name cut at a fixed width can run straight into digits: "SHOP0123456".
    if (last !== undefined && /\D\d{5,}$/.test(last)) {
      tokens[tokens.length - 1] = last.replace(/\d{5,}$/, '');
      continue;
    }
    break;
  }
  return tokens.join(' ').replace(/[\s,.-]+$/, '').trim();
}
