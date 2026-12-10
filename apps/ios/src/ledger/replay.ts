import { OpError, readOp, type OpCode } from '../ops';
import { LedgerState } from './state';

export type OpState = 'pending' | 'synced' | 'conflict';

export interface StoredOp {
  opId: string;
  body: unknown;
}

export type Outcome =
  | { kind: 'applied' }
  // The op no longer passes the checks against the ledger it now follows.
  | { kind: 'conflict'; code: OpCode; reason: string }
  // An `open` for an account that another op opened in the meantime. The app adds such
  // opens itself before an entry that needs the account, so it simply drops this one.
  | { kind: 'redundant' };

export interface Replayed {
  state: LedgerState;
  outcomes: Map<string, Outcome>;
  // Synced ops this client could not fold (a newer op format, or a bug). They are skipped.
  faults: { opId: string; message: string }[];
}

const failure = (error: unknown): { code: OpCode; reason: string } => (error instanceof OpError
  ? { code: error.code, reason: error.message }
  : { code: 'invariant', reason: error instanceof Error ? error.message : String(error) });

// Rebuilds the state: committed ops in `seq` order, then the outbox in queue order.
// This is the rebase: every pending op is checked again against the newest committed
// state, and one that fails becomes a conflict, as do pending ops that depended on it.
export function replay(synced: readonly StoredOp[], pending: readonly StoredOp[]): Replayed {
  const state = new LedgerState();
  const outcomes = new Map<string, Outcome>();
  const faults: Replayed['faults'] = [];
  for (const { opId, body } of synced) {
    try {
      state.apply(opId, readOp(body), { check: false, pending: false });
    } catch (error) {
      faults.push({ opId, message: failure(error).reason });
    }
  }
  for (const { opId, body } of pending) {
    try {
      const op = readOp(body);
      if (op.op === 'create' && op.entry.type === 'open' && state.isOpen(op.entry.account) && !state.hasOp(opId)) {
        outcomes.set(opId, { kind: 'redundant' });
        continue;
      }
      state.apply(opId, op, { check: true, pending: true });
      outcomes.set(opId, { kind: 'applied' });
    } catch (error) {
      outcomes.set(opId, { kind: 'conflict', ...failure(error) });
    }
  }
  return { state, outcomes, faults };
}
