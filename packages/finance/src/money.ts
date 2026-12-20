/**
 * Money in integer minor units (poisha; 1 BDT = 100 poisha).
 *
 * Every amount the finance package stores or adds is an integer number of
 * minor units. Decimal strings are parsed digit by digit, so no binary
 * floating point value ever enters a stored amount.
 */

export type Minor = number;

const MINOR_PER_MAJOR = 100;

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoneyError';
  }
}

function assertMinor(value: number, label = 'amount'): void {
  if (!Number.isSafeInteger(value)) {
    throw new MoneyError(`${label} is not a safe integer number of minor units`);
  }
}

/**
 * Parse a decimal amount in major units into minor units.
 * Accepts a plain number or a string such as "1,23,456.78", "Tk 1,234",
 * "BDT -50", "-0.10". A third or later decimal digit is rounded half away
 * from zero.
 */
export function toMinor(input: number | string): Minor {
  let text: string;
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) throw new MoneyError('amount is not a finite number');
    // Shortest round-trip decimal for the double, never its binary expansion.
    text = String(input);
    if (/e/i.test(text)) text = input.toFixed(2);
  } else {
    text = input;
  }
  return parseDecimal(text);
}

/** Alias of {@link toMinor} for strings typed by a person. */
export function parseMoney(text: string): Minor {
  return toMinor(text);
}

function parseDecimal(raw: string): Minor {
  let text = raw.trim().replace(/^(tk\.?|bdt|৳)\s*/i, '');
  let negative = false;
  if (text.startsWith('-')) {
    negative = true;
    text = text.slice(1).trim().replace(/^(tk\.?|bdt|৳)\s*/i, '');
  }
  text = text.replace(/,/g, '');
  const match = /^(\d*)(?:\.(\d*))?$/.exec(text);
  if (!match || (match[1] === '' && (match[2] ?? '') === '')) {
    throw new MoneyError(`not an amount: "${raw}"`);
  }
  const whole = match[1] === '' ? '0' : match[1];
  const fraction = match[2] ?? '';
  const cents = (fraction + '00').slice(0, 2);
  const roundUp = fraction.length > 2 && Number(fraction[2]) >= 5;
  const wholeMinor = Number(whole) * MINOR_PER_MAJOR;
  let minor = wholeMinor + Number(cents) + (roundUp ? 1 : 0);
  assertMinor(minor);
  if (negative && minor !== 0) minor = -minor;
  return minor;
}

/** Sum minor-unit amounts, refusing anything that is not a safe integer. */
export function sumMinor(values: readonly Minor[]): Minor {
  let total = 0;
  for (const v of values) {
    assertMinor(v);
    total += v;
    assertMinor(total, 'total');
  }
  return total;
}

/** Group an integer string the Bangladeshi way: 1,23,45,678. */
function groupBd(digits: string): string {
  if (digits.length <= 3) return digits;
  const last3 = digits.slice(-3);
  let rest = digits.slice(0, -3);
  const groups: string[] = [];
  while (rest.length > 2) {
    groups.unshift(rest.slice(-2));
    rest = rest.slice(0, -2);
  }
  if (rest) groups.unshift(rest);
  return `${groups.join(',')},${last3}`;
}

/** Plain decimal string in major units, for inputs and JSON: "1234.50". */
export function minorToDecimal(minor: Minor): string {
  assertMinor(minor);
  const negative = minor < 0;
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / MINOR_PER_MAJOR);
  const cents = String(abs % MINOR_PER_MAJOR).padStart(2, '0');
  return `${negative ? '-' : ''}${whole}.${cents}`;
}

/** Display form: "Tk 1,23,456.78", negative as "-Tk 1,234.00". */
export function formatMoney(minor: Minor): string {
  assertMinor(minor);
  const negative = minor < 0;
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / MINOR_PER_MAJOR);
  const cents = String(abs % MINOR_PER_MAJOR).padStart(2, '0');
  return `${negative ? '-' : ''}Tk ${groupBd(String(whole))}.${cents}`;
}

/**
 * Multiply a unit count by a per-unit price in minor units, rounding the
 * result half away from zero to a whole minor unit.
 */
export function unitsTimesPrice(units: number, priceMinor: Minor): Minor {
  assertMinor(priceMinor, 'price');
  if (!Number.isFinite(units)) throw new MoneyError('units is not a finite number');
  // Units may carry up to 4 decimals (fund units); scale to integers first.
  const scaledUnits = Math.round(units * 10_000);
  const product = scaledUnits * priceMinor;
  const sign = product < 0 ? -1 : 1;
  const value = sign * Math.round(Math.abs(product) / 10_000);
  assertMinor(value, 'value');
  return value;
}
