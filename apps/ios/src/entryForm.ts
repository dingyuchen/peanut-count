import { isDecimal, parseDecimal, sign } from './decimal';
import { isAccount, isCommodity } from './ledger/checks';
import { posting, transaction, type TransactionEntry } from './ops';
import { isSourceAccount, today } from './present';

// The fields of a simple entry: money moves between one source account (cash, bank,
// card) and one category.
export interface EntryForm {
  kind: 'expense' | 'income';
  amount: string;
  payee: string;
  category: string;
  source: string;
  date: string;
  currency: string;
}

export const blankForm = (defaults: Partial<EntryForm> = {}): EntryForm => ({
  kind: 'expense', amount: '', payee: '', category: 'Expenses:Uncategorized', source: 'Assets:Cash',
  date: today(), currency: 'SGD', ...defaults,
});

// The form for an existing two-posting entry, or null when it has another shape.
export function formOf(entry: TransactionEntry): EntryForm | null {
  if (entry.postings.length !== 2 || entry.postings.some((line) => line.cost || line.price || line.lot)) return null;
  const sourceIndex = entry.postings.findIndex((line) => isSourceAccount(line.account));
  if (sourceIndex < 0 || entry.postings[0].units.currency !== entry.postings[1].units.currency) return null;
  const source = entry.postings[sourceIndex];
  const category = entry.postings[1 - sourceIndex];
  const value = parseDecimal(source.units.number);
  return {
    kind: sign(value) < 0 ? 'expense' : 'income',
    amount: source.units.number.replace(/^-/, ''),
    payee: entry.payee ?? '', category: category.account, source: source.account,
    date: entry.date, currency: source.units.currency,
  };
}

// The entry the form describes. `base` keeps an edited entry's narration, tags, links and
// metadata, so editing an email draft keeps its provenance.
export function entryOf(form: EntryForm, flag: '*' | '!', base?: TransactionEntry): TransactionEntry {
  const amount = form.amount.trim();
  const out = form.kind === 'expense' ? `-${amount}` : amount;
  const into = form.kind === 'expense' ? amount : `-${amount}`;
  return transaction({
    date: form.date.trim(), flag, payee: form.payee.trim() || null,
    narration: base?.narration ?? (form.payee.trim() || 'Manual entry'),
    tags: base?.tags, links: base?.links, meta: base?.meta,
    postings: [posting(form.source.trim(), out, form.currency.trim()), posting(form.category.trim(), into, form.currency.trim())],
  });
}

const validDate = (value: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(value)
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

export function formProblems(form: EntryForm): Partial<Record<keyof EntryForm, string>> {
  const problems: Partial<Record<keyof EntryForm, string>> = {};
  const amount = form.amount.trim();
  if (!isDecimal(amount) || amount.startsWith('-') || sign(parseDecimal(amount)) === 0) problems.amount = 'Enter an amount such as 4.50.';
  if (!isAccount(form.category.trim())) problems.category = 'Use an account such as Expenses:Groceries.';
  if (!isAccount(form.source.trim()) || !isSourceAccount(form.source.trim())) problems.source = 'Use an Assets: or Liabilities: account.';
  else if (form.source.trim() === form.category.trim()) problems.category = 'Choose a category other than the account.';
  if (!validDate(form.date.trim())) problems.date = 'Use YYYY-MM-DD.';
  if (!isCommodity(form.currency.trim())) problems.currency = 'Use a currency code such as SGD.';
  return problems;
}
