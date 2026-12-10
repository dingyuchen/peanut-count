// The sync engine (PLAN §5, §8): the op log, the outbox and the local materialized view.
//
// A sync round pulls every op after the cursor, rebases the outbox onto them (each
// pending op is checked again; one that now fails becomes a conflict), pushes the outbox
// in chunks within the server's limits, records each accepted or rejected op, and then
// pulls the gap, which includes this device's own accepted ops and anything the server
// added alongside them (a duplicate hint or an auto-merge).

import { SerialQueue } from '../db/client';
import { OpLog, rowKey, type Accepted, type OpRecord, type Rejected, type RowChanges } from '../db/oplog';
import { materialize } from '../ledger/rows';
import { replay, type Replayed } from '../ledger/replay';
import type { Effect, LedgerState } from '../ledger/state';
import { HttpError, NetworkError } from '../net';
import { createOp, openEntry, type Op, type OpCode } from '../ops';
import { uuidv7 } from '../uuid';

export interface PulledOp {
  seq: number;
  op_id: string;
  body: unknown;
}

export interface PullPage {
  ops: PulledOp[];
  head: number;
  more: boolean;
}

export interface PushRequest {
  device_id: string;
  base_seq: number;
  ops: { op_id: string; body: unknown }[];
}

export interface PushResponse {
  accepted: Accepted[];
  rejected: Rejected[];
  head: number;
}

// The server side of the sync protocol (C2). Errors: NetworkError when unreachable,
// HttpError for an HTTP error response.
export interface Transport {
  readonly deviceId: string;
  pull(since: number, limit: number): Promise<PullPage>;
  push(request: PushRequest): Promise<PushResponse>;
}

export type SyncPhase = 'idle' | 'syncing' | 'offline' | 'error';

export interface SyncStatus {
  phase: SyncPhase;
  message?: string;
  lastSyncedAt?: number;
  pending: number;
  conflicts: number;
}

export interface SyncReport {
  pulled: number;
  pushed: number;
  rejected: number;
  conflicts: number;
}

export interface EngineOptions {
  pullLimit?: number;
  // Push limits from the C2 amendments: 500 ops and 2 MiB per request.
  maxPushOps?: number;
  maxPushBytes?: number;
  debounceMs?: number;
  newId?: () => string;
  log?: (message: string) => void;
}

const KNOWN_CODES: readonly string[] = ['invariant', 'schema', 'stale_target', 'merged', 'internal', 'too_large'];

const utf8Length = (text: string): number => {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; index++; } else bytes += 3;
  }
  return bytes;
};

// Room for the request envelope around the ops: device_id, base_seq and brackets.
const ENVELOPE_BYTES = 512;

export class SyncEngine {
  private readonly log: OpLog;
  private readonly queue = new SerialQueue();
  private readonly listeners = new Set<() => void>();
  private readonly options: Required<Omit<EngineOptions, 'log'>> & Pick<EngineOptions, 'log'>;
  private replayed: Replayed | null = null;
  private transport: Transport | null = null;
  private running: Promise<SyncReport> | null = null;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  status: SyncStatus = { phase: 'idle', pending: 0, conflicts: 0 };

  constructor(log: OpLog, options: EngineOptions = {}) {
    this.log = log;
    this.options = {
      pullLimit: 500, maxPushOps: 500, maxPushBytes: 2 * 1024 * 1024, debounceMs: 2000, newId: () => uuidv7(), ...options,
    };
  }

  // Listeners run after every change to the local ledger or the sync status.
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  // With a transport, sync is on; without one, ops stay in the outbox on this device.
  setTransport(transport: Transport | null): void {
    this.transport = transport;
    if (!transport) this.cancelSchedule();
  }

  get online(): boolean {
    return this.transport !== null;
  }

  // The current state, rebuilt from the op log on first use.
  state(): Promise<LedgerState> {
    return this.queue.run(async () => (await this.current()).state);
  }

  private async current(): Promise<Replayed> {
    if (!this.replayed) await this.rebuild();
    return this.replayed!;
  }

  // Replays the whole log, records the rebase outcome and brings the rows up to date.
  rebase(): Promise<void> {
    return this.queue.run(() => this.rebuild());
  }

  private async rebuild(): Promise<void> {
    const all = await this.log.all();
    const synced = all.filter((op) => op.state === 'synced');
    const pending = all.filter((op) => op.state === 'pending').sort((a, b) => a.position - b.position);
    const replayed = replay(synced.map(stored), pending.map(stored));
    for (const fault of replayed.faults) this.options.log?.(`Skipped synced op ${fault.opId}: ${fault.message}`);
    const conflicts = new Map<string, { code: OpCode; reason: string }>();
    const redundant: string[] = [];
    for (const [opId, outcome] of replayed.outcomes) {
      if (outcome.kind === 'conflict') conflicts.set(opId, outcome);
      if (outcome.kind === 'redundant') redundant.push(opId);
    }
    const existing = await this.log.snapshot();
    const changes: RowChanges = { upsert: [], remove: [] };
    const seen = new Set<string>();
    for (const directive of replayed.state.directives()) {
      seen.add(directive.id);
      const { row, postings } = materialize(replayed.state, directive);
      if (existing.get(directive.id) !== rowKey(row, postings)) changes.upsert.push({ row, postings });
    }
    for (const id of existing.keys()) if (!seen.has(id)) changes.remove.push(id);
    await this.log.settle(conflicts, redundant, changes);
    this.replayed = replayed;
    await this.refreshCounts();
  }

  private async refreshCounts(): Promise<void> {
    const counts = await this.log.counts();
    this.status = { ...this.status, pending: counts.pending, conflicts: counts.conflict };
    this.emit();
  }

  // Checks and applies new local ops optimistically, queues them in the outbox, and
  // schedules a sync. `build` sees the current state; opens for accounts that are not
  // open yet are added in front of the ops that need them. Returns the op ids, in order.
  submit(build: (state: LedgerState) => Op[]): Promise<string[]> {
    return this.queue.run(async () => {
      const { state } = await this.current();
      const ops = withOpens(state, build(state));
      const added: { opId: string; body: Op }[] = [];
      const touched = new Set<string>();
      try {
        for (const op of ops) {
          const opId = this.options.newId();
          const effect: Effect = state.apply(opId, op, { check: true, pending: true });
          for (const id of effect.changed) touched.add(id);
          for (const [id] of effect.statusChanges) touched.add(id);
          added.push({ opId, body: op });
        }
      } catch (error) {
        // An op failed after earlier ones in this call were applied: start over from the log.
        if (added.length) this.replayed = null;
        throw error;
      }
      const changes: RowChanges = {
        upsert: [...touched].map((id) => materialize(state, state.get(id)!)), remove: [],
      };
      try {
        await this.log.append(added, changes);
      } catch (error) {
        this.replayed = null;
        throw error;
      }
      await this.refreshCounts();
      this.schedule();
      return added.map(({ opId }) => opId);
    });
  }

  // Puts rejected ops back in the outbox; the next rebase checks them again.
  retry(opIds: readonly string[]): Promise<void> {
    return this.queue.run(async () => {
      await this.log.retry(opIds);
      await this.rebuild();
      this.schedule();
    });
  }

  // Drops rejected ops for good.
  discard(opIds: readonly string[]): Promise<void> {
    return this.queue.run(async () => {
      await this.log.discard(opIds);
      await this.rebuild();
    });
  }

  conflicts(): Promise<OpRecord[]> {
    return this.log.all().then((all) => all.filter((op) => op.state === 'conflict'));
  }

  // Debounced sync after local edits.
  schedule(delay = this.options.debounceMs): void {
    if (!this.transport) return;
    this.cancelSchedule();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.sync().catch(() => {});
    }, delay);
  }

  private cancelSchedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // One sync round. Calls during a round share it and run one more round after it, so
  // an edit made mid-round is pushed without waiting for the next trigger.
  sync(): Promise<SyncReport> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    const round = async (): Promise<SyncReport> => {
      let report: SyncReport;
      do {
        this.again = false;
        report = await this.round();
      } while (this.again);
      return report;
    };
    this.running = round().finally(() => { this.running = null; });
    return this.running;
  }

  private async round(): Promise<SyncReport> {
    const transport = this.transport;
    const report: SyncReport = { pulled: 0, pushed: 0, rejected: 0, conflicts: 0 };
    if (!transport) return report;
    this.cancelSchedule();
    this.setPhase('syncing');
    try {
      report.pulled += await this.pull(transport);
      await this.rebase();
      const pushed = await this.push(transport);
      report.pushed = pushed.accepted;
      report.rejected = pushed.rejected;
      if (pushed.accepted || pushed.rejected) {
        report.pulled += await this.pull(transport);
        await this.rebase();
      }
      report.conflicts = this.status.conflicts;
      this.status = { ...this.status, phase: 'idle', message: undefined, lastSyncedAt: Date.now() };
      this.emit();
      return report;
    } catch (error) {
      if (error instanceof NetworkError) this.setPhase('offline', error.message);
      else this.setPhase('error', error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  private setPhase(phase: SyncPhase, message?: string): void {
    this.status = { ...this.status, phase, message };
    this.emit();
  }

  // Pulls every page after the cursor. Returns the number of ops received.
  private async pull(transport: Transport): Promise<number> {
    let cursor = await this.log.cursor();
    let received = 0;
    for (;;) {
      const page = await transport.pull(cursor, this.options.pullLimit);
      let last = cursor;
      for (const op of page.ops) {
        if (!Number.isSafeInteger(op.seq) || op.seq <= last) throw new Error('The server returned ops out of order.');
        last = op.seq;
      }
      if (page.ops.length) await this.log.applyPulled(page.ops, last);
      received += page.ops.length;
      if (!page.more) return received;
      if (!page.ops.length) throw new Error('The server returned an empty page with more to come.');
      cursor = last;
    }
  }

  private async push(transport: Transport): Promise<{ accepted: number; rejected: number }> {
    const outbox = (await this.log.all()).filter((op) => op.state === 'pending').sort((a, b) => a.position - b.position);
    const result = { accepted: 0, rejected: 0 };
    for (const chunk of this.chunks(outbox)) await this.pushChunk(transport, chunk, result);
    return result;
  }

  // Splits the outbox into requests within the op count and byte limits.
  private chunks(outbox: readonly OpRecord[]): { op_id: string; body: unknown }[][] {
    const chunks: { op_id: string; body: unknown }[][] = [];
    let current: { op_id: string; body: unknown }[] = [];
    let bytes = ENVELOPE_BYTES;
    for (const { opId, body } of outbox) {
      const op = { op_id: opId, body };
      const size = utf8Length(JSON.stringify(op)) + 1;
      if (current.length && (current.length >= this.options.maxPushOps || bytes + size > this.options.maxPushBytes)) {
        chunks.push(current);
        current = [];
        bytes = ENVELOPE_BYTES;
      }
      current.push(op);
      bytes += size;
    }
    if (current.length) chunks.push(current);
    return chunks;
  }

  private async pushChunk(transport: Transport, ops: { op_id: string; body: unknown }[], result: { accepted: number; rejected: number }): Promise<void> {
    let response: PushResponse;
    try {
      response = await transport.push({ device_id: transport.deviceId, base_seq: await this.log.cursor(), ops });
    } catch (error) {
      // The server's limits may be lower than this client's: halve and try again. A
      // single op that is still too large can never be pushed.
      if (error instanceof HttpError && error.status === 413) {
        if (ops.length > 1) {
          const middle = Math.ceil(ops.length / 2);
          await this.pushChunk(transport, ops.slice(0, middle), result);
          await this.pushChunk(transport, ops.slice(middle), result);
          return;
        }
        await this.log.applyPushed([], [{ op_id: ops[0].op_id, code: 'too_large', reason: 'This change is too large to sync.' }]);
        result.rejected += 1;
        return;
      }
      throw error;
    }
    const sent = new Set(ops.map(({ op_id }) => op_id));
    const accepted = response.accepted.filter(({ op_id }) => sent.has(op_id));
    const rejected = response.rejected.filter(({ op_id }) => sent.has(op_id)).map((rejection) => ({
      ...rejection, code: KNOWN_CODES.includes(rejection.code) ? rejection.code : 'invariant',
    }));
    await this.log.applyPushed(accepted, rejected);
    result.accepted += accepted.length;
    result.rejected += rejected.length;
  }
}

const stored = ({ opId, body }: OpRecord) => ({ opId, body });

// Opens for the accounts the ops post to that are not open yet, in front of the first op
// that needs each. The server provisions only Assets:Cash and Expenses:Uncategorized.
export function withOpens(state: LedgerState, ops: readonly Op[]): Op[] {
  const opened = new Set<string>();
  const result: Op[] = [];
  const need = (account: string) => {
    if (state.isOpen(account) || opened.has(account)) return;
    opened.add(account);
    result.push(createOp(openEntry(account)));
  };
  for (const op of ops) {
    const entry = op.op === 'create' || op.op === 'amend' ? op.entry : null;
    if (entry?.type === 'transaction') for (const posting of entry.postings) need(posting.account);
    if (entry?.type === 'budget') need(entry.account);
    result.push(op);
  }
  return result;
}
