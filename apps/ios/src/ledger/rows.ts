// Materialized rows for the local `directives` and `postings` tables. They follow the
// server's rows (PLAN §4.3, peanut-core materialize.rs), plus two local columns: the
// entry itself, which editing needs, and whether an unsynced op last changed it.

import type { Entry } from '../ops';
import type { Directive, LedgerState } from './state';

export interface DirectiveRow {
  id: string;
  type: Entry['type'];
  date: string;
  flag: string | null;
  payee: string | null;
  narration: string | null;
  meta: string | null;
  links: string | null;
  tags: string | null;
  status: string;
  entry: string;
  pending: number;
}

export interface PostingRow {
  directiveId: string;
  idx: number;
  account: string;
  unitsNum: string;
  unitsCcy: string;
  costNum: string | null;
  costCcy: string | null;
  priceNum: string | null;
  priceCcy: string | null;
}

const list = (values: readonly string[] | undefined): string | null => (values?.length ? JSON.stringify(values) : null);

// The core names a sold lot `lot-<acquiring directive id>-<position of the acquiring
// posting, from 1>`, so the lot's cost is that posting's cost.
const LOT = /^lot-(.+)-(\d+)$/;

export function materialize(state: LedgerState, directive: Directive): { row: DirectiveRow; postings: PostingRow[] } {
  const { id, entry, status } = directive;
  const row: DirectiveRow = {
    id, type: entry.type, date: entry.date, flag: null, payee: null, narration: null,
    meta: null, links: null, tags: null, status, entry: JSON.stringify(entry), pending: directive.pending ? 1 : 0,
  };
  if (entry.type === 'transaction') {
    row.flag = entry.flag ?? '*';
    row.payee = entry.payee ?? null;
    row.narration = entry.narration;
    const meta = entry.meta ?? {};
    row.meta = Object.keys(meta).length ? JSON.stringify(meta) : null;
    row.links = list(entry.links);
    row.tags = list(entry.tags);
  } else if (entry.type === 'reverse') {
    const target = state.get(entry.target)?.entry;
    row.flag = '*';
    row.payee = target?.type === 'transaction' ? target.payee ?? null : null;
    row.narration = `Reversal of ${entry.target}`;
  }
  const postings = state.postings(id).map((posting, idx): PostingRow => {
    let cost = posting.cost ?? null;
    const lot = posting.lot ? LOT.exec(posting.lot) : null;
    if (lot) cost = state.postings(lot[1])[Number(lot[2]) - 1]?.cost ?? null;
    return {
      directiveId: id, idx, account: posting.account, unitsNum: posting.units.number, unitsCcy: posting.units.currency,
      costNum: cost?.number ?? null, costCcy: cost?.currency ?? null,
      priceNum: posting.price?.number ?? null, priceCcy: posting.price?.currency ?? null,
    };
  });
  return { row, postings };
}
