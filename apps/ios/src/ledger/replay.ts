import { OpError, readOp, type OpCode } from '../ops';
import { LedgerState } from './state';

export type OpState = 'pending' | 'synced' | 'conflict';

export interface StoredOp {
  opId: string;
  body: unknown;
}

export interface PendingOp extends StoredOp {
  // The server accepted it; the pull that reaches its seq has not happened yet.
  accepted?: boolean;
}

export type Outcome =
  | { kind: 'applied' }
  // The op no longer passes the checks against the ledger it now follows.
  | { kind: 'conflict'; code: OpCode; reason: string }
  // An `open` for an account that another op opened in the meantime. The app adds such
  // opens itself before an entry that needs the account, so it simply drops this one.
  | { kind: 'redundant' }
  // An accepted op that does not fold onto the ops pulled so far. It is committed on the
  // server, so it waits for the pull that brings the ops in front of it.
  | { kind: 'staged' };

export interface Replayed {
  state: LedgerState;
  outcomes: Map<string, Outcome>;
  // The first committed op this client could not fold (a newer op format, or a bug).
  // Replay stops there: the state is the prefix before it, and the outbox is not rebased.
  fault: { opId: string; message: string } | null;
}

const failure = (error: unknown): { code: OpCode; reason: string } => (error instanceof OpError
  ? { code: error.code, reason: error.message }
  : { code: 'invariant', reason: error instanceof Error ? error.message : String(error) });

// Rebuilds the state: committed ops in `seq` order, then the outbox in queue order.
// This is the rebase: every pending op is checked again against the newest committed
// state, and one that fails becomes a conflict, as do pending ops that depended on it.
export function replay(synced: readonly StoredOp[], pending: readonly PendingOp[]): Replayed {
  const state = new LedgerState();
  const outcomes = new Map<string, Outcome>();
  for (const { opId, body } of synced) {
    try {
      state.apply(opId, readOp(body), { check: false, pending: false });
    } catch (error) {
      return { state, outcomes, fault: { opId, message: failure(error).reason } };
    }
  }
  for (const { opId, body, accepted } of pending) {
    try {
      const op = readOp(body);
      if (!accepted && op.op === 'create' && op.entry.type === 'open' && state.isOpen(op.entry.account) && !state.hasOp(opId)) {
        outcomes.set(opId, { kind: 'redundant' });
        continue;
      }
      state.apply(opId, op, { check: !accepted, pending: true });
      outcomes.set(opId, { kind: 'applied' });
    } catch (error) {
      outcomes.set(opId, accepted ? { kind: 'staged' } : { kind: 'conflict', ...failure(error) });
    }
  }
  return { state, outcomes, fault: null };
}
