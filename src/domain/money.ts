import type { Milliunits } from './types.js';

const MILLIS_PER_UNIT = 1000n;
const DECIMAL = /^([+-]?)(\d+)(?:\.(\d{1,3}))?$/;

export class MoneyParseError extends Error {}

/** Converts an exact decimal string to YNAB milliunits without floating point arithmetic. */
export function decimalToMilliunits(input: string): Milliunits {
  const match = DECIMAL.exec(input.trim());
  if (!match) throw new MoneyParseError(`Invalid decimal amount: ${input}`);
  const sign = match[1] ?? '';
  const whole = match[2];
  const fraction = match[3] ?? '';
  if (whole === undefined) throw new MoneyParseError(`Invalid decimal amount: ${input}`);
  const fractionMillis = `${fraction}000`.slice(0, 3);
  const value = BigInt(whole) * MILLIS_PER_UNIT + BigInt(fractionMillis);
  return sign === '-' ? -value : value;
}

export function absoluteMilliunits(value: Milliunits): Milliunits {
  return value < 0n ? -value : value;
}

export function signedMilliunits(direction: 'DEBIT' | 'CREDIT', value: Milliunits): Milliunits {
  const absolute = absoluteMilliunits(value);
  return direction === 'DEBIT' ? -absolute : absolute;
}

export function milliunitsToDecimal(value: Milliunits): string {
  const sign = value < 0n ? '-' : '';
  const absolute = absoluteMilliunits(value);
  const whole = absolute / MILLIS_PER_UNIT;
  const fraction = (absolute % MILLIS_PER_UNIT).toString().padStart(3, '0');
  return `${sign}${whole}.${fraction}`;
}
