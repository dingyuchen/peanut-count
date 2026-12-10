// Lightweight ledger rules, checked on the device before an op is queued and again when
// the outbox is rebased onto newly pulled ops. The server's peanut-core is the authority:
// these checks mirror its grammar and per-currency balance rules (crates/peanut-core
// src/ledger.rs) so most rejections are caught offline, and leave out what needs the full
// booked ledger (lots, balance assertions, export precision). Each failure is an
// `invariant` error, as the core reports it.

import { add, formatDecimal, isDecimal, isZero, multiply, parseDecimal, sign, ZERO, type Decimal } from '../decimal';
import { OpError, type Amount, type Posting, type TransactionEntry } from '../ops';

const ROOTS = ['Assets', 'Liabilities', 'Equity', 'Income', 'Expenses'];

export function invariant(message: string): never {
  throw new OpError('invariant', message);
}

// `Root:Sub[:Sub...]`: each part after the root starts with an uppercase letter or digit
// and holds only ASCII letters, digits and hyphens; at most 255 bytes.
export function isAccount(name: string): boolean {
  const parts = name.split(':');
  return name.length <= 255 && parts.length >= 2 && ROOTS.includes(parts[0])
    && parts.slice(1).every((part) => /^[A-Z0-9][A-Za-z0-9-]*$/.test(part));
}

export function checkAccount(name: string): void {
  if (!isAccount(name)) invariant(`invalid Beancount account ${name}`);
}

// 1–24 characters: an uppercase first letter, an uppercase letter or digit last, and
// uppercase letters, digits and `_-.'` between.
export const isCommodity = (value: string): boolean => /^[A-Z](?:[A-Z0-9_.'-]{0,22}[A-Z0-9])?$/.test(value);

export function checkCommodity(value: string): void {
  if (!isCommodity(value)) invariant(`invalid commodity ${value}`);
}

export function checkAmount(amount: Amount): Decimal {
  checkCommodity(amount.currency);
  if (!isDecimal(amount.number)) invariant(`invalid decimal amount ${JSON.stringify(amount.number)}`);
  return parseDecimal(amount.number);
}

export function checkPositive(amount: Amount): Decimal {
  const value = checkAmount(amount);
  if (sign(value) <= 0) invariant('cost and price must be positive');
  return value;
}

const utf8Length = (value: string): number => {
  let bytes = 0;
  for (const char of value) {
    const code = char.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
};

// Rust's char::is_control: the C0 and C1 control characters.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export function checkText(value: string): void {
  if (utf8Length(value) > 4096 || CONTROL.test(value)) {
    invariant('text must be at most 4096 bytes and contain no control characters');
  }
}

// Tags and links: Beancount's `[A-Za-z0-9-_/.]+`, distinct.
export function checkLabels(kind: 'tag' | 'link', values: readonly string[]): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (!/^[A-Za-z0-9\-_/.]+$/.test(value)) invariant(`invalid Beancount ${kind} ${JSON.stringify(value)}`);
    if (seen.has(value)) invariant(`duplicate ${kind} ${JSON.stringify(value)}`);
    seen.add(value);
  }
}

// Metadata keys: `[a-z][A-Za-z0-9_-]+`, never `filename` or `lineno`.
export function checkMetaKey(key: string): void {
  if (!/^[a-z][A-Za-z0-9_-]+$/.test(key) || key === 'filename' || key === 'lineno') {
    invariant(`invalid Beancount metadata key ${JSON.stringify(key)}`);
  }
}

export function checkDate(date: string): void {
  const year = Number(date.slice(0, 4));
  if (!(year >= 1 && year <= 9999)) invariant('date must have a four-digit positive year');
}

// A posting's weight: units at cost or price, else the units themselves. A sale books
// against lots whose cost only the server knows, so it has no weight here.
function weight(posting: Posting): { currency: string; value: Decimal } | null {
  const units = checkAmount(posting.units);
  if (posting.sell || posting.lot) return null;
  if (posting.cost) {
    const cost = checkPositive(posting.cost);
    if (posting.price && posting.price.currency !== posting.cost.currency) {
      invariant('posting cost and price must use the same currency');
    }
    if (sign(units) <= 0 || posting.cost.currency === posting.units.currency) {
      invariant('an acquisition needs positive units and a cost in a different currency');
    }
    return { currency: posting.cost.currency, value: multiply(cost, units) };
  }
  if (posting.price) return { currency: posting.price.currency, value: multiply(checkPositive(posting.price), units) };
  return { currency: posting.units.currency, value: units };
}

// The transaction's own rules: field grammar, at least two postings, and weights that
// sum to zero in every currency. Account state is checked by the caller.
export function checkTransaction(entry: TransactionEntry): void {
  checkDate(entry.date);
  checkLabels('tag', entry.tags ?? []);
  checkLabels('link', entry.links ?? []);
  for (const [key, value] of Object.entries(entry.meta ?? {})) {
    checkMetaKey(key);
    checkText(value);
  }
  checkText(entry.narration);
  if (entry.payee) checkText(entry.payee);
  if (entry.postings.length < 2) invariant('a transaction needs at least two postings');
  const totals = new Map<string, Decimal>();
  let booked = false;
  for (const posting of entry.postings) {
    checkAccount(posting.account);
    const line = weight(posting);
    if (!line) {
      booked = true;
      continue;
    }
    totals.set(line.currency, add(totals.get(line.currency) ?? ZERO, line.value));
  }
  if (booked) return;
  for (const [currency, total] of totals) {
    if (!isZero(total)) invariant(`transaction is out of balance by ${formatDecimal(total)} ${currency}`);
  }
}

