import { describe, expect, it } from 'vitest';
import {
  formatMoney,
  MoneyError,
  minorToDecimal,
  parseMoney,
  sumMinor,
  toMinor,
  unitsTimesPrice,
} from './money.js';

describe('money in minor units', () => {
  it('adds 0.1 and 0.2 exactly', () => {
    const total = sumMinor([toMinor(0.1), toMinor(0.2)]);
    expect(total).toBe(30);
    expect(total).toBe(toMinor('0.3'));
    expect(minorToDecimal(total)).toBe('0.30');
  });

  it('round-trips a large value without drift', () => {
    const big = '98,76,54,32,109.87';
    const minor = parseMoney(big);
    expect(minor).toBe(9_876_543_210_987);
    expect(Number.isSafeInteger(minor)).toBe(true);
    expect(formatMoney(minor)).toBe('Tk 98,76,54,32,109.87');
    expect(toMinor(minorToDecimal(minor))).toBe(minor);
  });

  it('round-trips every cent value through decimal text', () => {
    for (let minor = -250; minor <= 250; minor++) {
      expect(toMinor(minorToDecimal(minor))).toBe(minor);
    }
  });

  it('converts doubles by their decimal form, not their binary expansion', () => {
    expect(toMinor(1.005)).toBe(101);
    expect(toMinor(2413.7)).toBe(241370);
    expect(toMinor(273819.65)).toBe(27381965);
    expect(toMinor(-12.5)).toBe(-1250);
  });

  it('parses currency prefixes, lakh commas and signs', () => {
    expect(parseMoney('Tk 1,23,456.78')).toBe(12345678);
    expect(parseMoney('BDT 50')).toBe(5000);
    expect(parseMoney('-Tk 10.5')).toBe(-1050);
    expect(parseMoney('.75')).toBe(75);
  });

  it('rejects text that is not an amount', () => {
    expect(() => parseMoney('')).toThrow(MoneyError);
    expect(() => parseMoney('12a')).toThrow(MoneyError);
    expect(() => parseMoney('1.2.3')).toThrow(MoneyError);
  });

  it('formats with Bangladeshi digit grouping', () => {
    expect(formatMoney(0)).toBe('Tk 0.00');
    expect(formatMoney(99999)).toBe('Tk 999.99');
    expect(formatMoney(100000)).toBe('Tk 1,000.00');
    expect(formatMoney(12345678)).toBe('Tk 1,23,456.78');
    expect(formatMoney(1234567890)).toBe('Tk 1,23,45,678.90');
    expect(formatMoney(-500)).toBe('-Tk 5.00');
  });

  it('refuses amounts that are not safe integers', () => {
    expect(() => sumMinor([0.5])).toThrow(MoneyError);
    expect(() => sumMinor([Number.MAX_SAFE_INTEGER, 1])).toThrow(MoneyError);
    expect(() => formatMoney(1.5)).toThrow(MoneyError);
  });

  it('multiplies units by a price and rounds to a whole poisha', () => {
    expect(unitsTimesPrice(1000, 1175)).toBe(1175000);
    expect(unitsTimesPrice(3, 1517)).toBe(4551);
    expect(unitsTimesPrice(0.5, 1)).toBe(1);
    expect(unitsTimesPrice(10.1234, 1000)).toBe(10123);
  });
});
