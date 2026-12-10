// What the screens show for entries and ops.

import type { LedgerLine } from './db/queries';
import { formatDecimal, negate, parseDecimal } from './decimal';
import type { LedgerState } from './ledger/state';
import { entryMeta, isEmailSourced, readOp, type Entry, type Posting, type TransactionEntry } from './ops';

export const isSourceAccount = (account: string): boolean => /^(Assets|Liabilities):/.test(account);

export interface Summary {
  title: string;
  category: string;
  source: string | null;
  // The change to the source account ("-4.50"), or the first posting's opposite.
  amount: string;
  currency: string;
}

export function summarize(payee: string | null | undefined, narration: string, lines: readonly LedgerLine[]): Summary {
  const source = lines.find((line) => isSourceAccount(line.account)) ?? null;
  const other = lines.find((line) => line !== source);
  const amount = source ? source.number : other ? formatDecimal(negate(parseDecimal(other.number))) : '0';
  return {
    title: payee || narration || 'Untitled',
    category: other?.account ?? '',
    source: source?.account ?? null,
    amount, currency: (source ?? other)?.currency ?? '',
  };
}

export const linesOf = (postings: readonly Posting[]): LedgerLine[] =>
  postings.map((line) => ({ account: line.account, number: line.units.number, currency: line.units.currency }));

export function summarizeEntry(entry: Entry): Summary {
  switch (entry.type) {
    case 'transaction': return summarize(entry.payee, entry.narration, linesOf(entry.postings));
    case 'budget': return { title: `Budget for ${entry.account}`, category: entry.account, source: null, amount: entry.amount.number, currency: entry.amount.currency };
    case 'open': return { title: `Open ${entry.account}`, category: entry.account, source: null, amount: '0', currency: '' };
    default: return { title: entry.type[0].toUpperCase() + entry.type.slice(1), category: '', source: null, amount: '0', currency: '' };
  }
}

export const sourceLabel = (entry: Entry): string => {
  if (isEmailSourced(entry)) return 'Email';
  return entryMeta(entry).source === 'statement' ? 'Statement' : 'Manual';
};

// A one-line description of an op, for the rejected-changes list.
export function describeOp(body: unknown, title: (id: string) => string): string {
  try {
    const op = readOp(body);
    switch (op.op) {
      case 'create':
        if (op.entry.type === 'reverse') return `Reverse ${title(op.entry.target)}`;
        return op.entry.type === 'transaction' ? `Add ${summarizeEntry(op.entry).title}` : summarizeEntry(op.entry).title;
      case 'amend': return op.entry.type === 'transaction' && op.entry.flag !== '!' ? `Confirm ${title(op.target)}` : `Edit ${title(op.target)}`;
      case 'void': return `Void ${title(op.target)}`;
      case 'merge': return `Merge ${title(op.absorb)} into ${title(op.keep)}`;
      case 'unmerge': return 'Undo a merge';
      case 'dismiss_duplicate': return `Keep both: ${title(op.target)}`;
    }
  } catch {
    return 'A change this app cannot read';
  }
}

export const today = (): string => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
};

// Which side of a duplicate pair a merge absorbs: the email-sourced draft. The other
// entry is kept. Null when neither side can be absorbed.
export function mergePair(state: LedgerState, draft: { id: string; entry: TransactionEntry }, other: string): { keep: string; absorb: string } | null {
  const candidate = state.get(other);
  if (!candidate || candidate.status !== 'active' || candidate.entry.type !== 'transaction') return null;
  if (isEmailSourced(draft.entry)) return { keep: other, absorb: draft.id };
  if (isEmailSourced(candidate.entry) && candidate.entry.flag === '!') return { keep: draft.id, absorb: other };
  return null;
}
