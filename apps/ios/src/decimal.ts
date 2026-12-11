// Exact decimal arithmetic on BigInt, for balance checks and budget sums. A value is
// an integer `units` scaled by 10^-scale: "-4.50" is { units: -450n, scale: 2 }.

export interface Decimal {
  units: bigint;
  scale: number;
}

// The core's decimal grammar: an optional minus sign, 1–38 whole digits, and if there is
// a point, 1–18 fraction digits. No plus sign, exponent or grouping.
const GRAMMAR = /^-?(\d{1,38})(?:\.(\d{1,18}))?$/;

export const isDecimal = (text: string): boolean => GRAMMAR.test(text);

export function parseDecimal(text: string): Decimal {
  const match = GRAMMAR.exec(text);
  if (!match) throw new Error(`invalid decimal amount ${JSON.stringify(text)}`);
  const fraction = match[2] ?? '';
  const units = BigInt(match[1] + fraction);
  return { units: text.startsWith('-') ? -units : units, scale: fraction.length };
}

const pow10 = (n: number): bigint => 10n ** BigInt(n);

function rescale(value: Decimal, scale: number): bigint {
  return value.units * pow10(scale - value.scale);
}

export const ZERO: Decimal = { units: 0n, scale: 0 };

export function add(a: Decimal, b: Decimal): Decimal {
  const scale = Math.max(a.scale, b.scale);
  return { units: rescale(a, scale) + rescale(b, scale), scale };
}

export const multiply = (a: Decimal, b: Decimal): Decimal => ({ units: a.units * b.units, scale: a.scale + b.scale });
export const negate = (a: Decimal): Decimal => ({ units: -a.units, scale: a.scale });
export const isZero = (a: Decimal): boolean => a.units === 0n;
export const sign = (a: Decimal): -1 | 0 | 1 => (a.units < 0n ? -1 : a.units > 0n ? 1 : 0);

export function compare(a: Decimal, b: Decimal): number {
  const scale = Math.max(a.scale, b.scale);
  const difference = rescale(a, scale) - rescale(b, scale);
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

// Plain notation without trailing zeros, like the core's normalized output ("4.5", "-12").
export function formatDecimal(value: Decimal): string {
  let { units, scale } = value;
  while (scale > 0 && units % 10n === 0n) {
    units /= 10n;
    scale -= 1;
  }
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, '0');
  const text = scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits;
  return negative ? `-${text}` : text;
}

// Whole hundredths, rounding half away from zero, for the two-decimal displays.
export function toHundredths(value: Decimal): bigint {
  if (value.scale <= 2) return value.units * pow10(2 - value.scale);
  const divisor = pow10(value.scale - 2);
  const quotient = value.units / divisor;
  const remainder = value.units % divisor;
  const half = remainder * 2n;
  if (half >= divisor) return quotient + 1n;
  if (half <= -divisor) return quotient - 1n;
  return quotient;
}

// A decimal string with exactly two fraction digits ("4.5" → "4.50").
export function twoDecimals(text: string): string {
  const cents = toHundredths(parseDecimal(text));
  const negative = cents < 0n;
  const digits = (negative ? -cents : cents).toString().padStart(3, '0');
  return `${negative ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}
