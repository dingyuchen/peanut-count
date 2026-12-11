// The directive state folded from ops: a TypeScript port of peanut-core's LedgerState
// (crates/peanut-core/src/ops.rs). Synced ops are applied in `seq` order without the
// ledger checks (the server already committed them); pending ops are applied after them
// with every check this client can run (see checks.ts). Op target rules follow OPS.md
// "Target rules" exactly, including their error codes, so a pending op that a pull
// made invalid fails here the way it would fail on the server.

import { compare, formatDecimal, negate, parseDecimal, sign } from '../decimal';
import {
  KIND_AUTH_HOLD, META, OpError, SOURCE_EMAIL, entryMeta,
  type BudgetEntry, type Entry, type Op, type OpKind, type Posting, type TransactionEntry,
} from '../ops';
import { checkAccount, checkAmount, checkCommodity, checkDate, checkPositive, checkTransaction, invariant } from './checks';

export type Status = 'active' | 'voided' | 'merged';

export interface Directive {
  id: string;
  entry: Entry;
  status: Status;
  // Changes whenever the entry's content or reversal state changes; unmerge restores it.
  version: number;
  // The last op that changed this directive has not been committed by the server yet.
  pending: boolean;
}

export interface MergeRecord {
  opId: string;
  keep: string;
  absorb: string;
  auto: boolean;
  keepBefore: Entry;
  keepVersionBefore: number;
  keepVersionAfter: number;
  absorbVersionBefore: number;
  // No longer in effect: undone by an `unmerge`, or ended when a void of `keep` past Undo
  // returned the absorbed entry to review (`ended` says which).
  undone: boolean;
  ended?: 'unmerged' | 'voided';
  // Op ids of the merge and of the unmerge or void that ended it, and whether each is still pending.
  pending: boolean;
  undoneBy?: string;
}

export interface Effect {
  changed: string[];
  statusChanges: [string, Status][];
}

interface AccountState {
  opened: string;
  currencies: readonly string[];
  closed?: string;
}

export interface ApplyOptions {
  // Run this client's ledger checks before applying (pending ops).
  check: boolean;
  pending: boolean;
}

const stale = (message: string) => new OpError('stale_target', message);
const merged = (message: string) => new OpError('merged', message);

export class LedgerState {
  private readonly order: string[] = [];
  private readonly entries = new Map<string, Directive>();
  private readonly ops = new Map<string, OpKind>();
  private readonly mergeRecords = new Map<string, MergeRecord>();
  private readonly mergeOrder: string[] = [];
  private readonly accounts = new Map<string, AccountState>();
  private readonly commodities = new Set<string>();
  private readonly reversed = new Set<string>();
  private clock = 0;

  // Validates `op`, then applies it. A failed op leaves the state unchanged: every
  // check runs before the first write.
  apply(opId: string, op: Op, { check, pending }: ApplyOptions): Effect {
    if (!opId || /[\u0000-\u001f\u007f-\u009f]/.test(opId)) {
      throw new OpError('schema', 'op_id must be nonempty and contain no control characters');
    }
    if (this.ops.has(opId)) invariant(`duplicate op_id ${opId}`);
    let effect: Effect;
    switch (op.op) {
      case 'create': effect = this.create(opId, op.entry, check, pending); break;
      case 'amend': {
        const directive = this.editable(op.target, 'target');
        if (directive.entry.type !== op.entry.type) invariant(`amend of ${op.target} must keep its entry type`);
        let entry = op.entry;
        // Confirming resolves the review, so a duplicate hint cannot stay.
        if (entry.type === 'transaction' && entry.flag !== '!' && entry.meta && META.possibleDuplicateOf in entry.meta) {
          const { [META.possibleDuplicateOf]: _, ...meta } = entry.meta;
          entry = withMeta(entry, meta);
        }
        if (check) {
          if (entry.type === 'transaction') this.checkTransaction(entry);
          else this.checkBudget(entry);
        }
        directive.entry = entry;
        this.touch(directive, pending);
        effect = { changed: [op.target], statusChanges: [] };
        break;
      }
      case 'void': {
        const directive = this.editable(op.target, 'target');
        // A draft keep (after an automatic merge, or one that absorbed a hold) is still a
        // draft. While its merge can be undone exactly, Undo is the way back, so the void
        // waits for it (OPS.md `void`).
        const keeping = this.mergeKeeping(op.target);
        if (keeping && this.unmergeConflict(this.mergeRecords.get(keeping)!) === null) {
          invariant(`target ${op.target} is the keep of merge ${keeping}; unmerge first`);
        }
        directive.status = 'voided';
        this.touch(directive, pending);
        // Past Undo (keep was amended), the void ends its merges and returns each absorbed
        // email to review rather than dropping it with keep.
        effect = { changed: [], statusChanges: [[op.target, 'voided'], ...this.endMergesKeeping(opId, op.target, pending)] };
        break;
      }
      case 'merge': effect = this.merge(opId, op.keep, op.absorb, op.auto === true, pending); break;
      case 'unmerge': effect = this.unmerge(opId, op.merge_op, pending); break;
      case 'dismiss_duplicate': {
        const directive = this.draft(op.target, 'target');
        const entry = directive.entry as TransactionEntry;
        if (!(META.possibleDuplicateOf in (entry.meta ?? {}))) {
          invariant(`target ${op.target} has no ${META.possibleDuplicateOf} hint`);
        }
        const { [META.possibleDuplicateOf]: _, ...meta } = entry.meta ?? {};
        directive.entry = withMeta(entry, meta);
        this.touch(directive, pending);
        effect = { changed: [op.target], statusChanges: [] };
        break;
      }
    }
    this.ops.set(opId, op.op);
    return effect;
  }

  get(id: string): Directive | undefined {
    return this.entries.get(id);
  }

  // Every directive in creation order, including voided and merged ones.
  directives(): Directive[] {
    return this.order.map((id) => this.entries.get(id)!);
  }

  merges(): MergeRecord[] {
    return this.mergeOrder.map((id) => this.mergeRecords.get(id)!);
  }

  // A merge's `unmerge` would pass the op rules.
  undoable(record: MergeRecord): boolean {
    return !record.undone && this.unmergeConflict(record) === null;
  }

  // Whether a transaction has a reversal (a reversal cannot be undone, so this stays true).
  isReversed(id: string): boolean {
    return this.reversed.has(id);
  }

  isOpen(account: string): boolean {
    return this.accounts.has(account);
  }

  hasOp(opId: string): boolean {
    return this.ops.has(opId);
  }

  // The booked postings of a transaction or reversal, as its rows show them. A reversal
  // negates its target's postings.
  postings(id: string): Posting[] {
    const directive = this.entries.get(id);
    if (!directive) return [];
    const { entry } = directive;
    if (entry.type === 'transaction') return entry.postings;
    if (entry.type !== 'reverse') return [];
    return this.postings(entry.target).map((posting) => ({
      ...posting, units: { ...posting.units, number: formatDecimal(negate(parseDecimal(posting.units.number))) },
    }));
  }

  private touch(directive: Directive, pending: boolean): void {
    directive.version = ++this.clock;
    directive.pending = pending;
  }

  private active(id: string, role: string): Directive {
    const directive = this.entries.get(id);
    if (!directive) throw stale(`${role} ${id} does not exist`);
    if (directive.status === 'voided') throw merged(`${role} ${id} was voided`);
    if (directive.status === 'merged') throw merged(`${role} ${id} was merged into another entry`);
    return directive;
  }

  private transaction(id: string, role: string): Directive {
    const directive = this.active(id, role);
    if (directive.entry.type !== 'transaction') invariant(`${role} ${id} is not a transaction`);
    return directive;
  }

  // An active `!` transaction or a budget: what `amend` and `void` may change.
  private editable(id: string, role: string): Directive {
    const directive = this.active(id, role);
    const { entry } = directive;
    if (entry.type === 'budget' || (entry.type === 'transaction' && entry.flag === '!')) return directive;
    if (entry.type === 'transaction') invariant(`${role} ${id} is confirmed; correct it with a reversal`);
    return invariant(`${role} ${id} is not a draft transaction or a budget`);
  }

  // An active `!` transaction.
  private draft(id: string, role: string): Directive {
    const directive = this.transaction(id, role);
    if ((directive.entry as TransactionEntry).flag !== '!') invariant(`${role} ${id} is confirmed; correct it with a reversal`);
    return directive;
  }

  private requireOpen(account: string, date: string, currency?: string): void {
    checkAccount(account);
    const found = this.accounts.get(account);
    if (!found || found.opened > date) invariant(`account ${account} is not open`);
    if (found.closed !== undefined && found.closed < date) invariant(`account ${account} is closed`);
    if (currency !== undefined && found.currencies.length && !found.currencies.includes(currency)) {
      invariant(`${account} does not allow ${currency}`);
    }
  }

  private checkTransaction(entry: TransactionEntry): void {
    checkTransaction(entry);
    // A duplicate hint asks for review, which only drafts get.
    if (entry.flag !== '!' && entry.meta && META.possibleDuplicateOf in entry.meta) {
      invariant(`a confirmed transaction cannot carry ${META.possibleDuplicateOf}`);
    }
    for (const posting of entry.postings) this.requireOpen(posting.account, entry.date, posting.units.currency);
  }

  private checkBudget(entry: BudgetEntry): void {
    checkDate(entry.date);
    checkAmount(entry.amount);
    this.requireOpen(entry.account, entry.date, entry.amount.currency);
  }

  private create(opId: string, entry: Entry, check: boolean, pending: boolean): Effect {
    if (check) checkDate(entry.date);
    switch (entry.type) {
      case 'open':
        if (check) {
          checkAccount(entry.account);
          if (this.accounts.has(entry.account)) invariant(`account ${entry.account} already exists`);
          const seen = new Set<string>();
          for (const currency of entry.currencies ?? []) {
            checkCommodity(currency);
            if (seen.has(currency)) invariant(`duplicate account currency ${currency}`);
            seen.add(currency);
          }
        }
        if (!this.accounts.has(entry.account)) {
          this.accounts.set(entry.account, { opened: entry.date, currencies: entry.currencies ?? [] });
        }
        break;
      case 'close': {
        if (check) this.requireOpen(entry.account, entry.date);
        const account = this.accounts.get(entry.account);
        if (account) account.closed = entry.date;
        break;
      }
      case 'commodity':
        if (check) {
          checkCommodity(entry.currency);
          if (this.commodities.has(entry.currency)) invariant(`${entry.currency} already declared`);
        }
        this.commodities.add(entry.currency);
        break;
      case 'transaction':
        if (check) this.checkTransaction(entry);
        break;
      case 'balance':
        if (check) {
          this.requireOpen(entry.account, entry.date);
          checkAmount(entry.amount);
        }
        break;
      case 'price':
        if (check) {
          checkCommodity(entry.currency);
          if (entry.currency === entry.amount.currency) invariant('price must name two different currencies');
          checkPositive(entry.amount);
        }
        break;
      case 'budget':
        if (check) this.checkBudget(entry);
        break;
      case 'reverse': {
        const target = this.active(entry.target, 'reversal target');
        if (target.entry.type === 'reverse') invariant('a reversal cannot itself be reversed');
        if (target.entry.type !== 'transaction') invariant(`reversal target ${entry.target} is not a transaction`);
        if (target.entry.flag === '!') invariant(`draft ${entry.target} cannot be reversed; amend or void it instead`);
        if (this.reversed.has(entry.target)) invariant(`transaction ${entry.target} was already reversed`);
        if (check) {
          for (const posting of target.entry.postings) this.requireOpen(posting.account, entry.date, posting.units.currency);
        }
        this.reversed.add(entry.target);
        this.touch(target, target.pending);
        break;
      }
    }
    this.order.push(opId);
    this.entries.set(opId, { id: opId, entry, status: 'active', version: ++this.clock, pending });
    return { changed: [opId], statusChanges: [] };
  }

  private merge(opId: string, keep: string, absorb: string, auto: boolean, pending: boolean): Effect {
    if (keep === absorb) invariant(`cannot merge ${keep} into itself`);
    const kept = this.transaction(keep, 'keep');
    // Merging into a reversed entry would hide the absorbed charge behind a net zero.
    if (this.reversed.has(keep)) invariant(`keep ${keep} was reversed`);
    const absorbed = this.draft(absorb, 'absorb');
    if (entryMeta(absorbed.entry)[META.source] !== SOURCE_EMAIL) {
      invariant(`absorb ${absorb} is not email-sourced (${META.source}: "${SOURCE_EMAIL}")`);
    }
    const result = mergedKeep(keep, kept.entry as TransactionEntry, absorbed.entry as TransactionEntry, auto);
    const record: MergeRecord = {
      opId, keep, absorb, auto, keepBefore: kept.entry, keepVersionBefore: kept.version, keepVersionAfter: 0,
      absorbVersionBefore: absorbed.version, undone: false, pending,
    };
    kept.entry = result;
    this.touch(kept, pending);
    record.keepVersionAfter = kept.version;
    absorbed.status = 'merged';
    this.touch(absorbed, pending);
    this.mergeRecords.set(opId, record);
    this.mergeOrder.push(opId);
    return { changed: [keep], statusChanges: [[absorb, 'merged']] };
  }

  private unmerge(opId: string, mergeOp: string, pending: boolean): Effect {
    const kind = this.ops.get(mergeOp);
    if (kind === undefined) throw stale(`merge op ${mergeOp} does not exist`);
    if (kind !== 'merge') invariant(`op ${mergeOp} is a ${kind}, not a merge`);
    const record = this.mergeRecords.get(mergeOp);
    if (!record) invariant(`merge ${mergeOp} has no record`);
    if (record.ended === 'voided') throw stale(`merge ${mergeOp} ended when its keep ${record.keep} was voided`);
    if (record.undone) throw stale(`merge ${mergeOp} was already undone`);
    const conflict = this.unmergeConflict(record);
    if (conflict) invariant(`cannot unmerge ${mergeOp}: ${conflict}`);
    const keep = this.entries.get(record.keep)!;
    keep.entry = record.keepBefore;
    keep.version = record.keepVersionBefore;
    keep.pending = pending;
    const absorb = this.entries.get(record.absorb)!;
    absorb.status = 'active';
    absorb.version = record.absorbVersionBefore;
    absorb.pending = pending;
    record.undone = true;
    record.ended = 'unmerged';
    record.undoneBy = opId;
    record.pending = pending;
    return { changed: [record.keep], statusChanges: [[record.absorb, 'active']] };
  }

  // Ends every merge in effect whose keep is `id`, which is being voided. Each absorbed
  // entry returns to active exactly as before its merge, version included.
  private endMergesKeeping(opId: string, id: string, pending: boolean): [string, Status][] {
    const changes: [string, Status][] = [];
    for (const mergeOp of this.mergeOrder) {
      const record = this.mergeRecords.get(mergeOp)!;
      if (record.undone || record.keep !== id) continue;
      Object.assign(record, { undone: true, ended: 'voided', undoneBy: opId, pending });
      const absorb = this.entries.get(record.absorb)!;
      absorb.status = 'active';
      absorb.version = record.absorbVersionBefore;
      absorb.pending = pending;
      changes.push([record.absorb, 'active']);
    }
    return changes;
  }

  // The latest merge in effect whose keep is `id`.
  mergeKeeping(id: string): string | null {
    for (let index = this.mergeOrder.length - 1; index >= 0; index -= 1) {
      const record = this.mergeRecords.get(this.mergeOrder[index])!;
      if (!record.undone && record.keep === id) return record.opId;
    }
    return null;
  }

  // Why a merge can no longer be undone exactly, if it cannot (the core's wording).
  private unmergeConflict(record: MergeRecord): string | null {
    const keep = this.entries.get(record.keep);
    const absorb = this.entries.get(record.absorb);
    if (!keep || !absorb) return 'an entry of the merge is missing';
    if (keep.status !== 'active') {
      return `keep ${record.keep} was ${keep.status === 'merged' ? 'absorbed by a later merge' : 'voided'} after the merge; undo that first`;
    }
    if (keep.version !== record.keepVersionAfter) {
      return `keep ${record.keep} changed after the merge: it was amended, reversed or kept in a later merge. `
        + 'Undo a later merge first; an amend or reversal stays';
    }
    return absorb.status !== 'merged' ? `absorb ${record.absorb} is no longer merged` : null;
  }
}

function withMeta(entry: TransactionEntry, meta: Record<string, string>): TransactionEntry {
  const { meta: _, postings, ...rest } = entry;
  const keys = Object.keys(meta).sort();
  return keys.length
    ? { ...rest, meta: Object.fromEntries(keys.map((key) => [key, meta[key]])), postings }
    : { ...rest, postings };
}

// `keep` after absorbing an email entry (OPS.md `merge`, effects 2–5).
function mergedKeep(id: string, keep: TransactionEntry, absorb: TransactionEntry, auto: boolean): TransactionEntry {
  const meta: Record<string, string> = { ...(keep.meta ?? {}) };
  let postings = keep.postings;
  if (meta[META.kind] === KIND_AUTH_HOLD) {
    const settled = settledPostings(keep.postings, absorb.postings);
    if (keep.flag !== '!' && JSON.stringify(settled) !== JSON.stringify(keep.postings)) {
      invariant(`confirmed hold ${id} cannot take a different settled amount`);
    }
    postings = settled;
    delete meta[META.kind];
  }
  delete meta[META.possibleDuplicateOf];
  for (const [key, value] of Object.entries(absorb.meta ?? {})) {
    if (key !== META.possibleDuplicateOf && key !== META.autoMerged) meta[key] = value;
  }
  if (auto) meta[META.autoMerged] = 'true';
  const links = [...(keep.links ?? [])];
  for (const link of absorb.links ?? []) if (!links.includes(link)) links.push(link);
  // Only the user confirms an entry (OPS.md merge step 2): an automatic merge leaves the
  // flag alone, so a draft keep stays a draft for review. An absorbed hold leaves it alone
  // too: a draft stays a draft hold until the settled alert is merged in and confirms the
  // final amount. Otherwise, a user's merge confirms `keep`.
  const absorbedHold = absorb.meta?.[META.kind] === KIND_AUTH_HOLD;
  const { flag, ...rest } = withMeta({ ...keep, postings }, meta);
  const result: TransactionEntry = (auto || absorbedHold) && flag === '!' ? { ...rest, flag } : rest;
  return links.length ? { ...result, links } : result;
}

// The hold's postings with each amount's magnitude replaced by the settled amount.
function settledPostings(hold: Posting[], settled: Posting[]): Posting[] {
  const simple = (postings: Posting[]) => postings.length === 2
    && postings[0].units.currency === postings[1].units.currency
    && postings.every((posting) => !posting.cost && !posting.price && !posting.sell && !posting.lot);
  if (!simple(hold) || !simple(settled)) invariant('a hold→settled merge needs two plain postings in one currency on each side');
  if (hold[0].units.currency !== settled[0].units.currency) invariant('the settled entry uses a different currency than the hold');
  const signOf = (posting: Posting) => sign(parseDecimal(posting.units.number));
  let shared = false;
  for (const left of hold) {
    for (const right of settled.filter((candidate) => candidate.account === left.account)) {
      if (signOf(left) !== signOf(right)) invariant('the hold and the settled entry move money in different directions');
      shared = true;
    }
  }
  if (!shared) invariant('the hold and the settled entry share no account');
  const text = settled[0].units.number.replace(/^-/, '');
  const magnitude = parseDecimal(text);
  return hold.map((posting) => {
    const value = parseDecimal(posting.units.number);
    const absolute = sign(value) < 0 ? negate(value) : value;
    if (compare(absolute, magnitude) === 0) return posting;
    const number = sign(value) < 0 && sign(magnitude) !== 0 ? `-${text}` : text;
    return { ...posting, units: { ...posting.units, number } };
  });
}
