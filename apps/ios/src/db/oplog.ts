import { and, asc, eq, inArray, isNotNull, max, sql } from 'drizzle-orm';
import type { DirectiveRow, PostingRow } from '../ledger/rows';
import type { OpCode } from '../ops';
import type { LedgerClient, LedgerDb } from './client';
import { cursors, directives, emailResolutions, ops, postings, preferences, type OpState } from './schema';

// The scope of the `cursors` row that holds the last contiguous seq pulled.
export const SYNC_CURSOR = 'last_synced_seq';

export type Runner = <T>(work: (ledger: LedgerClient) => Promise<T>) => Promise<T>;

// Work that commits or rolls back with a batch of queued ops; it gets their ids.
export type Within = (tx: LedgerDb, opIds: readonly string[]) => Promise<void>;

export interface OpRecord {
  opId: string;
  seq: number | null;
  body: unknown;
  state: OpState;
  position: number;
  code: OpCode | null;
  reason: string | null;
  createdAt: string;
}

export interface RowChanges {
  upsert: { row: DirectiveRow; postings: PostingRow[] }[];
  remove: string[];
}

export interface Accepted {
  op_id: string;
  seq: number;
  annotated_body: unknown;
}

export interface Rejected {
  op_id: string;
  code: string;
  reason: string;
}

// Rows are written a chunk at a time to stay below SQLite's bound-parameter limit.
const CHUNK = 50;

function chunks<T>(items: readonly T[], size = CHUNK): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < items.length; start += size) result.push(items.slice(start, start + size));
  return result;
}

async function writeRows(tx: LedgerDb, { upsert, remove }: RowChanges): Promise<void> {
  const ids = [...remove, ...upsert.map(({ row }) => row.id)];
  for (const part of chunks(ids)) await tx.delete(postings).where(inArray(postings.directiveId, part)).run();
  for (const part of chunks(remove)) await tx.delete(directives).where(inArray(directives.id, part)).run();
  for (const part of chunks(upsert)) {
    await tx.insert(directives).values(part.map(({ row }) => row)).onConflictDoUpdate({
      target: directives.id,
      set: Object.fromEntries((['type', 'date', 'flag', 'payee', 'narration', 'meta', 'links', 'tags', 'status', 'entry', 'pending'] as const)
        .map((column) => [column, sql.raw(`excluded.${directives[column].name}`)])),
    }).run();
  }
  const lines = upsert.flatMap((change) => change.postings);
  for (const part of chunks(lines)) await tx.insert(postings).values(part).run();
}

// The op log and its materialized rows in the encrypted ledger. Every method runs on the
// one LedgerClient connection, so reads never see a half-written change.
export class OpLog {
  private readonly run: Runner;

  constructor(run: Runner) {
    this.run = run;
  }

  all(): Promise<OpRecord[]> {
    return this.run(async ({ db }) => {
      const rows = await db.select().from(ops).orderBy(asc(sql`${ops.seq} IS NULL`), asc(ops.seq), asc(ops.position)).all();
      return rows as OpRecord[];
    });
  }

  cursor(): Promise<number> {
    return this.run(async ({ db }) => {
      const row = await db.select({ after: cursors.after }).from(cursors).where(eq(cursors.scope, SYNC_CURSOR)).get();
      return row?.after ?? 0;
    });
  }

  // Queues new local ops and writes the rows they changed, in one transaction, with
  // `within`. Conflict ops in `replaces` are dropped in it, and email resolutions that
  // waited for them move to the last new op, which stands in for them.
  append(added: readonly { opId: string; body: unknown }[], changes: RowChanges,
    { within, replaces = [] }: { within?: Within; replaces?: readonly string[] } = {}): Promise<void> {
    return this.run((ledger) => ledger.transaction(async (tx) => {
      const last = await tx.select({ position: max(ops.position) }).from(ops).get();
      let position = last?.position ?? 0;
      const createdAt = new Date().toISOString();
      for (const part of chunks(added)) {
        await tx.insert(ops).values(part.map(({ opId, body }) => ({ opId, body, state: 'pending' as const, position: ++position, createdAt }))).run();
      }
      await writeRows(tx, changes);
      const successor = added.at(-1)?.opId;
      for (const part of chunks(replaces)) {
        const gone = await tx.delete(ops).where(and(inArray(ops.opId, part), eq(ops.state, 'conflict'))).returning({ opId: ops.opId }).all();
        if (gone.length !== part.length) throw new Error('This change was already resolved.');
        if (successor) {
          await tx.update(emailResolutions).set({ opId: successor, state: 'waiting', reason: null })
            .where(inArray(emailResolutions.opId, part)).run();
        }
      }
      await within?.(tx, added.map(({ opId }) => opId));
    }));
  }

  // Stores one page of a pull and moves the cursor. Ops this device pushed become
  // synced, with the server's canonical body.
  applyPulled(page: readonly { seq: number; op_id: string; body: unknown }[], cursor: number): Promise<void> {
    return this.run((ledger) => ledger.transaction(async (tx) => {
      await this.commit(tx, page.map(({ seq, op_id, body }) => ({ op_id, seq, annotated_body: body })));
      await tx.insert(cursors).values({ scope: SYNC_CURSOR, after: cursor })
        .onConflictDoUpdate({ target: cursors.scope, set: { after: sql`max(${cursors.after}, excluded.${sql.identifier('after')})` } }).run();
    }));
  }

  // Records the server's answer to a push. Accepted ops stay in the outbox, staged with
  // their seq and canonical body, until a pull reaches them: the ops in front of them may
  // not be here yet, and folding them out of order could give a ledger the server never had.
  applyPushed(accepted: readonly Accepted[], rejected: readonly Rejected[]): Promise<void> {
    return this.run((ledger) => ledger.transaction(async (tx) => {
      for (const { op_id, seq, annotated_body } of accepted) {
        await tx.update(ops).set({ seq, body: annotated_body }).where(and(eq(ops.opId, op_id), eq(ops.state, 'pending'))).run();
      }
      for (const { op_id, code, reason } of rejected) {
        await tx.update(ops).set({ state: 'conflict', code, reason })
          .where(and(eq(ops.opId, op_id), eq(ops.state, 'pending'))).run();
      }
    }));
  }

  private async commit(tx: LedgerDb, committed: readonly Accepted[]): Promise<void> {
    if (!committed.length) return;
    const last = await tx.select({ position: max(ops.position) }).from(ops).get();
    let position = last?.position ?? 0;
    const createdAt = new Date().toISOString();
    for (const part of chunks(committed)) {
      await tx.insert(ops).values(part.map(({ op_id, seq, annotated_body }) => ({
        opId: op_id, seq, body: annotated_body, state: 'synced' as const, position: ++position, createdAt,
      }))).onConflictDoUpdate({
        target: ops.opId,
        set: { seq: sql`excluded.seq`, body: sql`excluded.body`, state: sql`excluded.state`, code: null, reason: null },
      }).run();
    }
  }

  // Records the outcome of a rebase and brings the rows up to date with it.
  settle(conflicts: ReadonlyMap<string, { code: OpCode; reason: string }>, redundant: readonly string[], changes: RowChanges): Promise<void> {
    return this.run((ledger) => ledger.transaction(async (tx) => {
      for (const [opId, { code, reason }] of conflicts) {
        await tx.update(ops).set({ state: 'conflict', code, reason }).where(and(eq(ops.opId, opId), eq(ops.state, 'pending'))).run();
      }
      for (const part of chunks(redundant)) {
        await tx.delete(ops).where(and(inArray(ops.opId, part), inArray(ops.state, ['pending', 'conflict']))).run();
      }
      await writeRows(tx, changes);
    }));
  }

  // Puts rejected ops back in the outbox, or drops them, by the user's choice.
  retry(opIds: readonly string[]): Promise<void> {
    return this.run((ledger) => ledger.transaction(async (tx) => {
      const last = await tx.select({ position: max(ops.position) }).from(ops).get();
      let position = last?.position ?? 0;
      for (const opId of opIds) {
        await tx.update(ops).set({ state: 'pending', code: null, reason: null, position: ++position })
          .where(and(eq(ops.opId, opId), eq(ops.state, 'conflict'))).run();
      }
    }));
  }

  // Discarding an op also forgets the email resolution that waited for it, so the email
  // is back in the inbox.
  discard(opIds: readonly string[]): Promise<void> {
    return this.run((ledger) => ledger.transaction(async (tx) => {
      for (const part of chunks(opIds)) {
        const gone = await tx.delete(ops).where(and(inArray(ops.opId, part), eq(ops.state, 'conflict'))).returning({ opId: ops.opId }).all();
        if (gone.length) await tx.delete(emailResolutions).where(inArray(emailResolutions.opId, gone.map(({ opId }) => opId))).run();
      }
    }));
  }

  // Every materialized row, keyed by directive id, as the JSON the diff compares.
  snapshot(): Promise<Map<string, string>> {
    return this.run(async ({ db }) => {
      const [rows, lines] = await Promise.all([
        db.select().from(directives).all(),
        db.select().from(postings).orderBy(asc(postings.directiveId), asc(postings.idx)).all(),
      ]);
      const byDirective = new Map<string, PostingRow[]>();
      for (const line of lines) {
        const list = byDirective.get(line.directiveId) ?? [];
        list.push(line);
        byDirective.set(line.directiveId, list);
      }
      return new Map(rows.map((row) => [row.id, rowKey(row as DirectiveRow, byDirective.get(row.id) ?? [])]));
    });
  }

  preference(key: string): Promise<string | undefined> {
    return this.run(async ({ db }) => (await db.select({ value: preferences.value }).from(preferences).where(eq(preferences.key, key)).get())?.value);
  }

  setPreference(key: string, value: string | null): Promise<void> {
    return this.run(async ({ db }) => {
      if (value === null) await db.delete(preferences).where(eq(preferences.key, key)).run();
      else await db.insert(preferences).values({ key, value }).onConflictDoUpdate({ target: preferences.key, set: { value } }).run();
    });
  }

  counts(): Promise<{ pending: number; conflict: number; synced: number }> {
    return this.run(async ({ db }) => {
      const rows = await db.select({ state: ops.state, total: sql<number>`count(*)` }).from(ops).groupBy(ops.state).all();
      const counts = { pending: 0, conflict: 0, synced: 0 };
      for (const { state, total } of rows) counts[state] = Number(total);
      return counts;
    });
  }

  highestSeq(): Promise<number> {
    return this.run(async ({ db }) => Number((await db.select({ seq: max(ops.seq) }).from(ops).where(isNotNull(ops.seq)).get())?.seq ?? 0));
  }
}

// The same JSON for equal rows, whichever side built them.
export function rowKey(row: DirectiveRow, lines: readonly PostingRow[]): string {
  const { id, type, date, flag, payee, narration, meta, links, tags, status, entry, pending } = row;
  return JSON.stringify([id, type, date, flag, payee, narration, meta, links, tags, status, entry, pending,
    lines.map(({ idx, account, unitsNum, unitsCcy, costNum, costCcy, priceNum, priceCcy }) =>
      [idx, account, unitsNum, unitsCcy, costNum, costCcy, priceNum, priceCcy])]);
}
