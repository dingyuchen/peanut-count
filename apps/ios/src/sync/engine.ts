// The sync engine (PLAN §5, §8): the op log, the outbox and the local materialized view.
//
// A sync round pulls every op after the cursor, rebases the outbox onto them (each
// pending op is checked again; one that now fails becomes a conflict), pushes the outbox
// in chunks within the server's limits, records each accepted or rejected op, and then
// pulls the gap, which includes this device's own accepted ops and anything the server
// added alongside them (a duplicate hint or an auto-merge).
//
// - A round belongs to the transport it started with. Changing the transport (sign-out,
//   another account, an erase) cancels it: its requests are aborted and nothing it
//   receives afterwards is stored.
// - An accepted op stays staged in the outbox, with its seq, until a pull reaches it, so
//   the committed ops this device folds are always a prefix of the server's log.
// - If a committed op cannot be folded, the ledger keeps its last good state, and sync
//   and local edits stop until an update of the app can read that op.
// - Transient failures (offline, 408, 429, 5xx) are retried with capped, jittered backoff;
//   `nudge` retries at once when the network comes back. Any other refusal (a 409 too)
//   stops sync and is shown, and holds automatic sync for this transport: local edits,
//   the foreground and the network coming back send nothing (the outbox keeps the ops),
//   until the user's Sync now or a new session.
// - When the server asks clients to wait (429, or a Retry-After), the earliest time it named
//   is kept apart from the backoff and the edit debounce: no automatic trigger (an edit, the
//   network coming back, the app returning to the foreground) sends anything before it. Only
//   the user's own Sync now does.

import { SerialQueue } from '../db/client';
import { OpLog, rowKey, type Accepted, type OpRecord, type Rejected, type RowChanges, type Within } from '../db/oplog';
import { materialize } from '../ledger/rows';
import { replay, type Replayed } from '../ledger/replay';
import type { Effect, LedgerState } from '../ledger/state';
import { HttpError, NetworkError, StaleSessionError } from '../net';
import { createOp, openEntry, readOp, type Op, type OpCode } from '../ops';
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
// HttpError for an HTTP error response, StaleSessionError once `signal` is aborted.
export interface Transport {
  readonly deviceId: string;
  pull(since: number, limit: number, signal?: AbortSignal): Promise<PullPage>;
  push(request: PushRequest, signal?: AbortSignal): Promise<PushResponse>;
}

export type SyncPhase = 'idle' | 'syncing' | 'offline' | 'error' | 'update_required';

export interface SyncStatus {
  phase: SyncPhase;
  message?: string;
  lastSyncedAt?: number;
  pending: number;
  conflicts: number;
  // When the next automatic retry is due, after a transient failure.
  retryAt?: number;
  // A committed op this app cannot fold: sync and edits are paused.
  fault?: { opId: string; message: string };
}

export interface SyncReport {
  pulled: number;
  pushed: number;
  rejected: number;
  conflicts: number;
}

export interface Timers {
  set(work: () => void, delay: number): unknown;
  clear(handle: unknown): void;
}

export interface EngineOptions {
  pullLimit?: number;
  // Push limits from the C2 amendments: 500 ops and 2 MiB per request.
  maxPushOps?: number;
  maxPushBytes?: number;
  debounceMs?: number;
  // Backoff after transient failures: the first delay and the cap.
  retryBaseMs?: number;
  retryMaxMs?: number;
  random?: () => number;
  timers?: Timers;
  // The clock, for the server's earliest retry time.
  now?: () => number;
  newId?: () => string;
  log?: (message: string) => void;
}

// A committed op this client cannot fold, so it cannot know the ledger past it.
export class ReplicaFaultError extends Error {
  readonly opId: string;

  constructor(opId: string, reason: string) {
    super(`This iPhone can’t read a change from the server (${opId}): ${reason} Sync and edits are paused until an update of the app can read it.`);
    this.opId = opId;
  }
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
// The longest Retry-After honored.
const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;

// A failure that may pass if the same request is sent again later.
export function isTransient(error: unknown): boolean {
  if (error instanceof NetworkError) return true;
  return error instanceof HttpError && (error.status === 408 || error.status === 429 || error.status >= 500);
}

const defaultTimers: Timers = { set: (work, delay) => setTimeout(work, delay), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) };

export class SyncEngine {
  private readonly log: OpLog;
  private readonly queue = new SerialQueue();
  private readonly listeners = new Set<() => void>();
  private readonly options: Required<Omit<EngineOptions, 'log'>> & Pick<EngineOptions, 'log'>;
  private replayed: Replayed | null = null;
  private transport: Transport | null = null;
  // Bumped by every transport change. A round stops as soon as it no longer matches.
  private epoch = 0;
  private abort: AbortController | null = null;
  private running: Promise<SyncReport> | null = null;
  private again = false;
  private timer: unknown = null;
  private attempt = 0;
  // The earliest time the server allows the next automatic request (429 or Retry-After).
  private notBefore = 0;
  // A permanent refusal (a 4xx other than 408 and 429) stopped sync for this transport:
  // nothing automatic is sent until the user syncs or the transport is replaced.
  private held = false;
  status: SyncStatus = { phase: 'idle', pending: 0, conflicts: 0 };

  constructor(log: OpLog, options: EngineOptions = {}) {
    this.log = log;
    this.options = {
      pullLimit: 500, maxPushOps: 500, maxPushBytes: 2 * 1024 * 1024, debounceMs: 2000,
      retryBaseMs: 2000, retryMaxMs: 5 * 60 * 1000, random: Math.random, timers: defaultTimers, now: Date.now,
      newId: () => uuidv7(), ...options,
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
  // A round of the previous transport is cancelled: use `detach` to also wait for it.
  setTransport(transport: Transport | null): void {
    this.epoch += 1;
    this.abort?.abort();
    this.abort = null;
    this.transport = transport;
    this.cancelSchedule();
    this.attempt = 0;
    this.held = false;
    if (this.status.retryAt) this.status = { ...this.status, retryAt: undefined };
    if (this.status.phase === 'update_required') this.setPhase('idle');
  }

  // Stops sync and waits until a running round has stopped. Call before signing out,
  // switching accounts or erasing the ledger.
  async detach(): Promise<void> {
    this.setTransport(null);
    await this.running?.catch(() => {});
    if (this.status.phase === 'syncing' || this.status.phase === 'offline') this.setPhase('idle');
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
    const replayed = replay(synced.map(stored), pending.map(staged));
    if (replayed.fault) {
      // Keep the rows and the outbox as they were: the ledger past this op is unknown.
      const { opId, message } = replayed.fault;
      this.options.log?.(`Cannot fold synced op ${opId}: ${message}`);
      this.replayed ??= replayed;
      this.status = { ...this.status, phase: 'error', message: new ReplicaFaultError(opId, message).message, fault: { opId, message } };
      this.emit();
      return;
    }
    const conflicts = new Map<string, { code: OpCode; reason: string }>();
    const redundant: string[] = [];
    for (const [opId, outcome] of replayed.outcomes) {
      if (outcome.kind === 'conflict') conflicts.set(opId, outcome);
      if (outcome.kind === 'redundant') redundant.push(opId);
    }
    // An open the server refused because another device opened the account first: the
    // account is open now, so the open is dropped instead of waiting in review.
    for (const op of all) {
      if (op.state !== 'conflict') continue;
      const body = readable(op.body);
      if (body?.op === 'create' && body.entry.type === 'open' && replayed.state.isOpen(body.entry.account)) redundant.push(op.opId);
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
    if (this.status.fault) this.status = { ...this.status, phase: 'idle', message: undefined, fault: undefined };
    await this.refreshCounts();
  }

  private async refreshCounts(): Promise<void> {
    const counts = await this.log.counts();
    this.status = { ...this.status, pending: counts.pending, conflicts: counts.conflict };
    this.emit();
  }

  private requireHealthy(): void {
    const { fault } = this.status;
    if (fault) throw new ReplicaFaultError(fault.opId, fault.message);
  }

  // Checks and applies new local ops optimistically, queues them in the outbox, and
  // schedules a sync. `build` sees the current state; opens for accounts that are not
  // open yet are added in front of the ops that need them. Returns the op ids, in order.
  //
  // `within` runs in the same transaction as the queued ops, with their ids: a record
  // that must exist exactly when the ops do (an import marker, an email resolution) is
  // written there. If it throws, nothing is queued. `replaces` are conflict ops that the
  // new ops stand in for; they are dropped in the same transaction.
  submit(build: (state: LedgerState) => Op[], { within, replaces = [] }: { within?: Within; replaces?: readonly string[] } = {}): Promise<string[]> {
    return this.queue.run(async () => {
      if (!this.replayed) await this.rebuild();
      this.requireHealthy();
      const { state } = this.replayed!;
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
        await this.log.append(added, changes, { within, replaces });
      } catch (error) {
        this.replayed = null;
        throw error;
      }
      if (replaces.length) this.replayed = null;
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

  // How long the server still asks this device to wait, in milliseconds.
  private serverWait(): number {
    return Math.max(0, this.notBefore - this.options.now());
  }

  // Debounced sync after local edits; never before the server's earliest retry time.
  schedule(delay = this.options.debounceMs): void {
    if (!this.transport || this.held) return;
    delay = Math.max(delay, this.serverWait());
    this.cancelSchedule();
    this.timer = this.options.timers.set(() => {
      this.timer = null;
      if (!this.held) this.start().catch(() => {});
    }, delay);
  }

  private cancelSchedule(): void {
    if (this.timer !== null) this.options.timers.clear(this.timer);
    this.timer = null;
  }

  // The network came back: retry now instead of waiting out the backoff, unless the server
  // asked to wait: then at the time it named.
  nudge(): void {
    if (!this.transport || this.status.fault || this.held) return;
    if (this.status.phase !== 'offline' && this.status.phase !== 'error' && !this.status.pending && this.timer === null) return;
    if (this.serverWait() > 0) {
      if (this.timer === null) this.schedule(0);
      return;
    }
    this.attempt = 0;
    this.cancelSchedule();
    this.start().catch(() => {});
  }

  // A sync the app starts by itself (sign-in, foreground, an email filled in): at once,
  // or at the server's earliest retry time if it asked to wait.
  syncSoon(): Promise<SyncReport | null> {
    if (this.held) return Promise.resolve(null);
    if (this.serverWait() > 0) {
      if (this.timer === null) this.schedule(0);
      return Promise.resolve(null);
    }
    return this.start();
  }

  // One sync round, now: the user's Sync now. (The app's own triggers use syncSoon.) Calls
  // during a round share it and run one more round after it, so an edit made mid-round is
  // pushed without waiting for the next trigger.
  sync(): Promise<SyncReport> {
    if (this.status.phase === 'update_required')
      return Promise.reject(new HttpError(426, 'client_too_old', this.status.message ?? 'Update required'));
    // The user asked: a hold after a permanent refusal ends here.
    this.held = false;
    return this.start();
  }

  private start(): Promise<SyncReport> {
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
    const epoch = this.epoch;
    const abort = new AbortController();
    this.abort = abort;
    // Throws once the transport this round started with has been replaced.
    const live = () => {
      if (epoch !== this.epoch) throw new StaleSessionError();
    };
    const run: Round = { transport, signal: abort.signal, live };
    this.cancelSchedule();
    this.status = { ...this.status, retryAt: undefined };
    this.setPhase('syncing');
    try {
      report.pulled += await this.pull(run);
      await this.rebaseIn(run);
      const pushed = await this.push(run);
      report.pushed = pushed.accepted;
      report.rejected = pushed.rejected;
      if (pushed.accepted || pushed.rejected) {
        report.pulled += await this.pull(run);
        await this.rebaseIn(run);
      }
      report.conflicts = this.status.conflicts;
      this.attempt = 0;
      this.notBefore = 0;
      this.status = { ...this.status, phase: 'idle', message: undefined, lastSyncedAt: Date.now() };
      this.emit();
      return report;
    } catch (error) {
      if (epoch !== this.epoch || error instanceof StaleSessionError) {
        // Cancelled: whoever replaced the transport owns the status now.
        if (epoch === this.epoch) this.setPhase('idle');
        throw error instanceof StaleSessionError ? error : new StaleSessionError();
      }
      if (error instanceof ReplicaFaultError) {
        this.emit();
        throw error;
      }
      if (error instanceof HttpError && error.status === 426) {
        this.held = true;
        this.cancelSchedule();
        this.setPhase('update_required', error.message);
        throw error;
      }
      if (error instanceof NetworkError) this.setPhase('offline', error.message);
      else this.setPhase('error', error instanceof Error ? error.message : String(error));
      if (isTransient(error)) this.retryLater(error);
      else if (error instanceof HttpError) {
        this.held = true;
        this.cancelSchedule();
      }
      throw error;
    } finally {
      if (this.abort === abort) this.abort = null;
    }
  }

  // Rebases, unless the round was cancelled; stops the round on a fold fault.
  private async rebaseIn(run: Round): Promise<void> {
    run.live();
    await this.queue.run(async () => {
      run.live();
      await this.rebuild();
    });
    this.requireHealthy();
  }

  // Schedules the next round after a transient failure: exponential backoff from
  // retryBaseMs up to retryMaxMs, with jitter, or the server's Retry-After.
  private retryLater(error: unknown): void {
    const exponential = Math.min(this.options.retryMaxMs, this.options.retryBaseMs * 2 ** this.attempt);
    const jittered = Math.round(exponential * (0.5 + this.options.random() / 2));
    const asked = error instanceof HttpError && error.retryAfterMs !== undefined ? Math.min(error.retryAfterMs, MAX_RETRY_AFTER_MS) : undefined;
    const delay = asked ?? jittered;
    this.attempt += 1;
    // Asked by the server to wait: no automatic trigger may come sooner.
    if (asked !== undefined || (error instanceof HttpError && error.status === 429)) {
      this.notBefore = Math.max(this.notBefore, this.options.now() + delay);
    }
    this.schedule(delay);
    this.status = { ...this.status, retryAt: this.options.now() + Math.max(delay, this.serverWait()) };
    this.emit();
  }

  private setPhase(phase: SyncPhase, message?: string): void {
    this.status = { ...this.status, phase, message };
    this.emit();
  }

  // Pulls every page after the cursor. Returns the number of ops received.
  private async pull({ transport, signal, live }: Round): Promise<number> {
    let cursor = await this.log.cursor();
    let received = 0;
    for (;;) {
      live();
      const page = await transport.pull(cursor, this.options.pullLimit, signal);
      live();
      let last = cursor;
      for (const op of page.ops) {
        if (!Number.isSafeInteger(op.seq) || op.seq <= last) throw new Error('The server returned ops out of order.');
        last = op.seq;
      }
      if (page.ops.length) await this.queue.run(async () => {
        live();
        await this.log.applyPulled(page.ops, last);
      });
      received += page.ops.length;
      if (!page.more) return received;
      if (!page.ops.length) throw new Error('The server returned an empty page with more to come.');
      cursor = last;
    }
  }

  private async push(run: Round): Promise<{ accepted: number; rejected: number }> {
    // Ops the server already accepted wait, staged, for the pull that reaches them.
    const outbox = (await this.log.all()).filter((op) => op.state === 'pending' && op.seq === null).sort((a, b) => a.position - b.position);
    const result = { accepted: 0, rejected: 0 };
    for (const chunk of this.chunks(outbox)) await this.pushChunk(run, chunk, result);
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

  private async pushChunk(run: Round, ops: { op_id: string; body: unknown }[], result: { accepted: number; rejected: number }): Promise<void> {
    const { transport, signal, live } = run;
    let response: PushResponse;
    try {
      const base = await this.log.cursor();
      live();
      response = await transport.push({ device_id: transport.deviceId, base_seq: base, ops }, signal);
    } catch (error) {
      // The server's limits may be lower than this client's: halve and try again. A
      // single op that is still too large can never be pushed.
      if (error instanceof HttpError && error.status === 413) {
        if (ops.length > 1) {
          const middle = Math.ceil(ops.length / 2);
          await this.pushChunk(run, ops.slice(0, middle), result);
          await this.pushChunk(run, ops.slice(middle), result);
          return;
        }
        await this.queue.run(async () => {
          live();
          await this.log.applyPushed([], [{ op_id: ops[0].op_id, code: 'too_large', reason: 'This change is too large to sync.' }]);
        });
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
    await this.queue.run(async () => {
      live();
      await this.log.applyPushed(accepted, rejected);
    });
    result.accepted += accepted.length;
    result.rejected += rejected.length;
  }
}

interface Round {
  transport: Transport;
  signal: AbortSignal;
  live(): void;
}

const stored = ({ opId, body }: OpRecord) => ({ opId, body });
// A pending op, and whether the server has already accepted it (it has a seq).
const staged = ({ opId, body, seq }: OpRecord) => ({ opId, body, accepted: seq !== null });

function readable(body: unknown): Op | null {
  try {
    return readOp(body);
  } catch {
    return null;
  }
}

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
