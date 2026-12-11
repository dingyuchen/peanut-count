import { useEffect, useState } from 'react';
import { rollup, type BudgetLine } from './budgets';
import { OpLog, type OpRecord } from './db/oplog';
import { budgetInputs, recentAccounts, transactions, type LedgerTransaction } from './db/queries';
import type { LedgerState, MergeRecord } from './ledger/state';
import { duplicateCandidates, type TransactionEntry } from './ops';
import { today } from './present';
import { ledgerRunner, withLedger } from './storage';
import { SyncEngine, type SyncStatus } from './sync/engine';

export interface Draft {
  id: string;
  entry: TransactionEntry;
  pending: boolean;
  duplicates: string[];
}

export interface LedgerData {
  transactions: LedgerTransaction[];
  budgets: BudgetLine[];
  accounts: string[];
  conflicts: OpRecord[];
  drafts: Draft[];
  merges: { record: MergeRecord; undoable: boolean }[];
  state: LedgerState | null;
  status: SyncStatus;
}

// An engine for the ledger as it is now. After an erase it refuses to read or write, so
// nothing late lands in the new ledger; boot creates a new one.
export const createEngine = (): SyncEngine => new SyncEngine(new OpLog(ledgerRunner()), {
  log: (message) => console.warn(message),
});

const EMPTY: LedgerData = {
  transactions: [], budgets: [], accounts: [], conflicts: [], drafts: [], merges: [], state: null,
  status: { phase: 'idle', pending: 0, conflicts: 0 },
};

function drafts(state: LedgerState): Draft[] {
  return state.directives().flatMap((directive) => directive.status === 'active' && directive.entry.type === 'transaction'
    && directive.entry.flag === '!'
    ? [{ id: directive.id, entry: directive.entry, pending: directive.pending, duplicates: duplicateCandidates(directive.entry) }]
    : []).reverse();
}

// Everything the screens show, reloaded after each change to the ledger. Reloads that
// pile up while one runs collapse into one more.
export function useLedger(engine: SyncEngine | null): LedgerData & { reload(): void } {
  const [data, setData] = useState<LedgerData>(EMPTY);
  const [version, setVersion] = useState(0);
  useEffect(() => engine?.subscribe(() => setVersion((value) => value + 1)), [engine]);
  useEffect(() => {
    if (!engine) return;
    let current = true;
    const date = today();
    Promise.all([
      engine.state(), transactions(withLedger), budgetInputs(withLedger, date), recentAccounts(withLedger), engine.conflicts(),
    ]).then(([state, items, inputs, accounts, conflicts]) => {
      if (!current) return;
      setData({
        transactions: items, accounts, conflicts, state, status: engine.status,
        budgets: rollup(inputs.budgets, inputs.postings, date),
        drafts: drafts(state),
        merges: state.merges().map((record) => ({ record, undoable: state.undoable(record) })).reverse(),
      });
    }).catch((error: unknown) => console.warn('Could not load the ledger', error));
    return () => { current = false; };
  }, [engine, version]);
  return { ...data, status: engine?.status ?? data.status, reload: () => setVersion((value) => value + 1) };
}
