// Ledger op bodies (format 2), as defined by crates/peanut-core/OPS.md.
//
// This is the only module that builds or parses op bodies, so a change to the op
// contract touches this file alone. Bodies are plain JSON: the server stores the
// canonical body it returns in `annotated_body` and in pulls, and the app keeps it
// verbatim.

export interface Amount {
  number: string;
  currency: string;
}

export interface Posting {
  account: string;
  units: Amount;
  cost?: Amount;
  price?: Amount;
  sell?: boolean;
  lot?: string;
}

export type Flag = '*' | '!';
export type Booking = 'STRICT' | 'FIFO';
export const PERIODS = ['daily', 'weekly', 'monthly', 'quarterly', 'yearly'] as const;
export type Period = typeof PERIODS[number];

export interface TransactionEntry {
  type: 'transaction';
  date: string;
  flag?: Flag;
  payee?: string | null;
  narration: string;
  tags?: string[];
  links?: string[];
  meta?: Record<string, string>;
  postings: Posting[];
}

export type Entry =
  | { type: 'open'; date: string; account: string; currencies?: string[]; booking?: Booking }
  | { type: 'close'; date: string; account: string }
  | { type: 'commodity'; date: string; currency: string }
  | TransactionEntry
  | { type: 'balance'; date: string; account: string; amount: Amount }
  | { type: 'price'; date: string; currency: string; amount: Amount }
  | { type: 'reverse'; date: string; target: string }
  | { type: 'budget'; date: string; account: string; period: Period; amount: Amount };

export type EntryType = Entry['type'];
export type BudgetEntry = Extract<Entry, { type: 'budget' }>;

export type Op =
  | { op: 'create'; entry: Entry }
  | { op: 'amend'; target: string; entry: TransactionEntry | BudgetEntry }
  | { op: 'void'; target: string }
  | { op: 'merge'; keep: string; absorb: string; auto?: boolean }
  | { op: 'unmerge'; merge_op: string }
  | { op: 'dismiss_duplicate'; target: string };

export type OpKind = Op['op'];

// Rejection codes of the sync protocol (CONTRACTS C2 amendments). `internal` means the
// server's ledger core faulted on the op; `too_large` is this client's own code for an
// op that alone exceeds the push size limit.
export type OpCode = 'invariant' | 'schema' | 'stale_target' | 'merged' | 'internal' | 'too_large';

export class OpError extends Error {
  readonly code: OpCode;

  constructor(code: OpCode, message: string) {
    super(message);
    this.code = code;
  }
}

// Reserved metadata keys (OPS.md "Reserved metadata keys").
export const META = {
  source: 'source',
  kind: 'kind',
  bankMerchant: 'bank_merchant',
  possibleDuplicateOf: 'possible_duplicate_of',
  autoMerged: 'auto_merged',
  emailFingerprint: 'email_fingerprint',
  cardLast4: 'card_last4',
} as const;
export const SOURCE_EMAIL = 'email';
export const KIND_AUTH_HOLD = 'auth_hold';

// The provisioning ops open accounts on this date, so accounts the app opens use it too:
// an entry of any date can then post to them.
export const OPEN_DATE = '1970-01-01';

// --- Construction ---------------------------------------------------------------

// A transaction body in canonical form: defaults (`*`, no tags, links or metadata,
// no payee) are left out, as the core leaves them out.
export function transaction({ date, flag = '*', payee, narration, tags = [], links = [], meta = {}, postings }: {
  date: string;
  flag?: Flag;
  payee?: string | null;
  narration: string;
  tags?: readonly string[];
  links?: readonly string[];
  meta?: Readonly<Record<string, string>>;
  postings: readonly Posting[];
}): TransactionEntry {
  // Built in the core's field order, so a body reads like the server's canonical one.
  const entry: Partial<TransactionEntry> & { type: 'transaction' } = { type: 'transaction', date };
  if (flag === '!') entry.flag = '!';
  if (payee) entry.payee = payee;
  entry.narration = narration;
  if (tags.length) entry.tags = [...tags];
  if (links.length) entry.links = [...links];
  const keys = Object.keys(meta).sort();
  if (keys.length) entry.meta = Object.fromEntries(keys.map((key) => [key, meta[key]]));
  entry.postings = postings.map((line) => ({ ...line, units: { ...line.units } }));
  return entry as TransactionEntry;
}

export const posting = (account: string, number: string, currency: string): Posting =>
  ({ account, units: { number, currency } });

export const openEntry = (account: string, date = OPEN_DATE): Entry => ({ type: 'open', date, account });

export const budgetEntry = (date: string, account: string, period: Period, amount: Amount): BudgetEntry =>
  ({ type: 'budget', date, account, period, amount: { ...amount } });

export const createOp = (entry: Entry): Op => ({ op: 'create', entry });
export const amendOp = (target: string, entry: TransactionEntry | BudgetEntry): Op => ({ op: 'amend', target, entry });
export const voidOp = (target: string): Op => ({ op: 'void', target });
export const mergeOp = (keep: string, absorb: string, auto = false): Op =>
  (auto ? { op: 'merge', keep, absorb, auto } : { op: 'merge', keep, absorb });
export const unmergeOp = (mergeOp: string): Op => ({ op: 'unmerge', merge_op: mergeOp });
export const dismissDuplicateOp = (target: string): Op => ({ op: 'dismiss_duplicate', target });

// --- Reading --------------------------------------------------------------------

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function schema(message: string): never {
  throw new OpError('schema', message);
}

// Unknown fields are a schema error, as in the core (serde deny_unknown_fields).
function fields(value: JsonObject, what: string, required: readonly string[], optional: readonly string[] = []): void {
  for (const key of required) if (!(key in value)) schema(`${what} is missing ${key}`);
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) schema(`${what} has an unknown field ${key}`);
  }
}

function string(value: Json | undefined, what: string): string {
  if (typeof value !== 'string') schema(`${what} must be a string`);
  return value;
}

function strings(value: Json | undefined, what: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) schema(`${what} must be a list of strings`);
  return value.map((item) => string(item, what));
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function date(value: Json | undefined): string {
  const text = string(value, 'date');
  const parsed = DATE.test(text) ? new Date(`${text}T00:00:00Z`) : null;
  if (!parsed || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    schema(`invalid date ${JSON.stringify(text)}`);
  }
  return text;
}

function amount(value: Json | undefined, what: string): Amount {
  if (!isObject(value)) schema(`${what} must be an amount`);
  fields(value, what, ['number', 'currency']);
  return { number: string(value.number, `${what} number`), currency: string(value.currency, `${what} currency`) };
}

function readPosting(value: Json): Posting {
  if (!isObject(value)) schema('a posting must be an object');
  fields(value, 'posting', ['account', 'units'], ['cost', 'price', 'sell', 'lot']);
  const result: Posting = { account: string(value.account, 'account'), units: amount(value.units, 'units') };
  if (value.cost !== undefined && value.cost !== null) result.cost = amount(value.cost, 'cost');
  if (value.price !== undefined && value.price !== null) result.price = amount(value.price, 'price');
  if (value.sell !== undefined) {
    if (typeof value.sell !== 'boolean') schema('sell must be a boolean');
    if (value.sell) result.sell = true;
  }
  if (value.lot !== undefined && value.lot !== null) result.lot = string(value.lot, 'lot');
  return result;
}

function readMeta(value: Json | undefined): Record<string, string> {
  if (value === undefined) return {};
  if (!isObject(value)) schema('meta must be an object');
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, string(item, `meta ${key}`)]));
}

export function readEntry(value: unknown): Entry {
  if (!isObject(value)) schema('an entry must be an object');
  const type = value.type;
  switch (type) {
    case 'open': {
      fields(value, 'open', ['type', 'date', 'account'], ['currencies', 'booking']);
      const entry: Entry = { type, date: date(value.date), account: string(value.account, 'account') };
      const currencies = strings(value.currencies, 'currencies');
      if (currencies.length) entry.currencies = currencies;
      if (value.booking !== undefined) {
        if (value.booking !== 'STRICT' && value.booking !== 'FIFO') schema('booking must be STRICT or FIFO');
        entry.booking = value.booking;
      }
      return entry;
    }
    case 'close':
      fields(value, 'close', ['type', 'date', 'account']);
      return { type, date: date(value.date), account: string(value.account, 'account') };
    case 'commodity':
      fields(value, 'commodity', ['type', 'date', 'currency']);
      return { type, date: date(value.date), currency: string(value.currency, 'currency') };
    case 'transaction': {
      fields(value, 'transaction', ['type', 'date', 'narration', 'postings'], ['flag', 'payee', 'tags', 'links', 'meta']);
      if (value.flag !== undefined && value.flag !== '*' && value.flag !== '!') schema('flag must be "*" or "!"');
      if (!Array.isArray(value.postings)) schema('postings must be a list');
      const payee = value.payee === undefined || value.payee === null ? null : string(value.payee, 'payee');
      return transaction({
        date: date(value.date), flag: value.flag === '!' ? '!' : '*', payee,
        narration: string(value.narration, 'narration'),
        tags: strings(value.tags, 'tags'), links: strings(value.links, 'links'), meta: readMeta(value.meta),
        postings: value.postings.map(readPosting),
      });
    }
    case 'balance':
      fields(value, 'balance', ['type', 'date', 'account', 'amount']);
      return { type, date: date(value.date), account: string(value.account, 'account'), amount: amount(value.amount, 'amount') };
    case 'price':
      fields(value, 'price', ['type', 'date', 'currency', 'amount']);
      return { type, date: date(value.date), currency: string(value.currency, 'currency'), amount: amount(value.amount, 'amount') };
    case 'reverse':
      fields(value, 'reverse', ['type', 'date', 'target']);
      return { type, date: date(value.date), target: string(value.target, 'target') };
    case 'budget': {
      fields(value, 'budget', ['type', 'date', 'account', 'period', 'amount']);
      const period = string(value.period, 'period');
      if (!(PERIODS as readonly string[]).includes(period)) schema(`unknown budget period ${period}`);
      return budgetEntry(date(value.date), string(value.account, 'account'), period as Period, amount(value.amount, 'amount'));
    }
    default:
      return schema(`unknown entry type ${JSON.stringify(type)}`);
  }
}

// Reads a stored or received body. A JSON object with an `op` key is format 2;
// anything else is a format 1 bare entry, which means `create` (OPS.md "Format versions").
export function readOp(body: unknown): Op {
  if (!isObject(body)) schema('an op body must be an object');
  if (!('op' in body)) return createOp(readEntry(body));
  if ('type' in body) schema('an op body cannot have both op and type');
  const target = () => string(body.target, 'target');
  switch (body.op) {
    case 'create':
      fields(body, 'create', ['op', 'entry']);
      return createOp(readEntry(body.entry));
    case 'amend': {
      fields(body, 'amend', ['op', 'target', 'entry']);
      const entry = readEntry(body.entry);
      if (entry.type !== 'transaction' && entry.type !== 'budget') schema('amend entry must be a transaction or a budget');
      return amendOp(target(), entry);
    }
    case 'void':
      fields(body, 'void', ['op', 'target']);
      return voidOp(target());
    case 'merge': {
      fields(body, 'merge', ['op', 'keep', 'absorb'], ['auto']);
      if (body.auto !== undefined && typeof body.auto !== 'boolean') schema('auto must be a boolean');
      const op = { op: 'merge' as const, keep: string(body.keep, 'keep'), absorb: string(body.absorb, 'absorb') };
      return body.auto === true ? { ...op, auto: true } : op;
    }
    case 'unmerge':
      fields(body, 'unmerge', ['op', 'merge_op']);
      return unmergeOp(string(body.merge_op, 'merge_op'));
    case 'dismiss_duplicate':
      fields(body, 'dismiss_duplicate', ['op', 'target']);
      return dismissDuplicateOp(target());
    default:
      return schema(`unknown op ${JSON.stringify(body.op)}`);
  }
}

export const entryMeta = (entry: Entry): Readonly<Record<string, string>> =>
  (entry.type === 'transaction' ? entry.meta ?? {} : {});

export const isDraft = (entry: Entry): entry is TransactionEntry => entry.type === 'transaction' && entry.flag === '!';

export const isEmailSourced = (entry: Entry): boolean => entryMeta(entry)[META.source] === SOURCE_EMAIL;

// Directive ids a draft may duplicate (comma-separated in the matcher's hint).
export function duplicateCandidates(entry: Entry): string[] {
  const hint = entryMeta(entry)[META.possibleDuplicateOf];
  return hint ? hint.split(',').map((id) => id.trim()).filter(Boolean) : [];
}

// The ids an op acts on, for showing what a pending or rejected op was about.
export function opTargets(op: Op): string[] {
  switch (op.op) {
    case 'create': return op.entry.type === 'reverse' ? [op.entry.target] : [];
    case 'amend': case 'void': case 'dismiss_duplicate': return [op.target];
    case 'merge': return [op.keep, op.absorb];
    case 'unmerge': return [];
  }
}
