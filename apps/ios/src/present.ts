// What the screens show for entries and ops.

import type { LedgerLine } from './db/queries';
import { formatDecimal, negate, parseDecimal } from './decimal';
import type { LedgerState, MergeRecord } from './ledger/state';
import { KIND_AUTH_HOLD, META, entryMeta, isEmailSourced, readOp, unmergeOp, type Entry, type Op, type Posting, type TransactionEntry } from './ops';
import type { ActivityItem } from './remote';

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

// What Review shows for a draft. A draft that keeps a merge in effect offers Undo while the
// merge can be undone exactly, and Void once it cannot (an edit made it permanent; the void
// then ends the merge and returns the absorbed entry to review). Only a merge that absorbed
// a card hold (`kind: auth_hold`) is labelled as one.
export interface DraftReview {
  label: string;
  note: string | null;
  // The merge to undo, when `action` is 'undo'.
  merge: string | null;
  action: 'undo' | 'void';
}

export function draftReview(state: LedgerState | null, draft: { id: string; entry: Entry }): DraftReview {
  const id = state?.mergeKeeping(draft.id) ?? null;
  const record = id === null ? undefined : state!.merges().find((merge) => merge.opId === id);
  if (!state || !record) return { label: sourceLabel(draft.entry), note: null, merge: null, action: 'void' };
  const absorbed = state.get(record.absorb)?.entry;
  const hold = absorbed !== undefined && entryMeta(absorbed)[META.kind] === KIND_AUTH_HOLD;
  const matched = hold ? 'A card hold was matched to this entry.' : 'An email was matched to this entry.';
  return state.undoable(record)
    ? { label: hold ? 'Card hold' : 'Matched email', note: `${matched} If that’s wrong, undo the merge before you edit it.`, merge: id, action: 'undo' }
    : { label: hold ? 'Card hold' : 'Matched email', note: matched, merge: null, action: 'void' };
}

// Which side of a duplicate pair a merge absorbs: the email-sourced draft. The other
// entry is kept. Null when neither side can be absorbed.
export function mergePair(state: LedgerState, draft: { id: string; entry: TransactionEntry }, other: string): { keep: string; absorb: string } | null {
  const candidate = state.get(other);
  if (!candidate || candidate.status !== 'active' || candidate.entry.type !== 'transaction') return null;
  if (isEmailSourced(draft.entry)) return { keep: other, absorb: draft.id };
  if (isEmailSourced(candidate.entry) && candidate.entry.flag === '!') return { keep: draft.id, absorb: other };
  return null;
}

// One Activity card per change. The server's item for an automatic merge has the merge's op
// id as its id, so it joins the replica's record of that merge: one card, whose Undo the
// replica decides (offered only while the merge can be undone exactly), sending the
// server's own undo body when it has one for this merge. A server item for a merge this
// iPhone has not pulled yet has no Undo until it has. Other items (automatic
// categorizations) keep the server's undo.
export type ActivityCard =
  | { kind: 'merge'; key: string; record: MergeRecord; undoable: boolean; undo: Op | null }
  | { kind: 'remote'; key: string; item: ActivityItem; undo: Op | null };

export function activityCards(merges: { record: MergeRecord; undoable: boolean }[], remote: ActivityItem[]): ActivityCard[] {
  const served = new Map(remote.map((item) => [item.id, item]));
  const known = new Set(merges.map(({ record }) => record.opId));
  const cards: ActivityCard[] = merges.map(({ record, undoable }) => {
    const body = served.get(record.opId)?.undo;
    const exact = body?.op === 'unmerge' && body.merge_op === record.opId ? body : null;
    const live = undoable && !record.undone;
    return { kind: 'merge', key: record.opId, record, undoable: live, undo: live ? exact ?? unmergeOp(record.opId) : null };
  });
  for (const item of remote) {
    if (known.has(item.id)) continue;
    const undo = item.undo && item.undo.op !== 'unmerge' ? item.undo : null;
    cards.push({ kind: 'remote', key: item.id, item, undo });
  }
  return cards;
}
