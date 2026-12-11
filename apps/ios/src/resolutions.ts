// Filled-in emails waiting to be resolved on the server (C4). The edge marks an email
// resolved once, by the op that recorded it, and keeps the fields of that first resolve:
// a completed resolve cannot be changed. So the client resolves each email exactly once.
//
// - The row is written in the same transaction as the entry's create (see `writeResolution`),
//   with the fields that create records. There is never an entry without its resolution or
//   the other way round, and an email can be filled in once.
// - It is sent only after the server acknowledged the create, since C4 answers 409
//   stale_target until then. Editing the entry later is an ordinary amend: the resolution
//   does not change and is never sent again.
// - Before the create is acknowledged, a rejected create replaced by a corrected one moves the
//   row to the new create with its fields (OpLog.append); a discarded one deletes the row, and
//   the email is back in the inbox (OpLog.discard).
// - The send belongs to one account and one ledger: once either is replaced the flush stops
//   (StaleSessionError) before anything else is sent or written.
// - A refusal other than 409 stale_target, 408, 429 or 5xx is kept as `failed`, with the
//   reason, for the user to try again or dismiss.

import { and, eq } from 'drizzle-orm';
import type { LedgerDb } from './db/client';
import type { Runner } from './db/oplog';
import { emailResolutions, ops, type ResolutionFields } from './db/schema';
import { HttpError, NetworkError, StaleSessionError } from './net';
import type { Resolution } from './remote';

export interface StoredResolution {
  fingerprint: string;
  opId: string;
  fields: ResolutionFields;
  state: 'waiting' | 'failed';
  reason: string | null;
}

export class AlreadyFilledError extends Error {
  constructor() {
    super('This email was already filled in. Find its entry in the ledger.');
  }
}

// In the transaction that queues the entry for an email: remembers to resolve it.
export async function writeResolution(tx: LedgerDb, fingerprint: string, opId: string, fields: ResolutionFields): Promise<void> {
  const inserted = await tx.insert(emailResolutions).values({ fingerprint, opId, fields, state: 'waiting' })
    .onConflictDoNothing().returning({ fingerprint: emailResolutions.fingerprint }).all();
  if (!inserted.length) throw new AlreadyFilledError();
}

// In the transaction that replaces a rejected create (never acknowledged) with a corrected
// one: the resolution, already moved to the new create, takes the fields it records.
export async function correctResolution(tx: LedgerDb, opId: string, fields: ResolutionFields): Promise<void> {
  await tx.update(emailResolutions).set({ fields, state: 'waiting', reason: null }).where(eq(emailResolutions.opId, opId)).run();
}

// Whether a failed resolve may succeed later without the user doing anything.
function retryable(error: unknown): boolean {
  if (error instanceof NetworkError) return true;
  if (!(error instanceof HttpError)) return false;
  return (error.status === 409 && error.code === 'stale_target') || error.status === 408 || error.status === 429 || error.status >= 500;
}

export class Resolutions {
  private readonly run: Runner;
  private readonly remote: { resolveEmail(fingerprint: string, resolution: Resolution): Promise<void> };
  private flushing: Promise<void> | null = null;

  constructor(run: Runner, remote: { resolveEmail(fingerprint: string, resolution: Resolution): Promise<void> }) {
    this.run = run;
    this.remote = remote;
  }

  all(): Promise<StoredResolution[]> {
    return this.run(async ({ db }) => (await db.select().from(emailResolutions).all()) as StoredResolution[]);
  }

  // Sends each waiting resolution whose op is synced. One flush at a time.
  flush(): Promise<void> {
    this.flushing ??= this.send().finally(() => { this.flushing = null; });
    return this.flushing;
  }

  private async send(): Promise<void> {
    const ready = await this.run(async ({ db }) => db.select({
      fingerprint: emailResolutions.fingerprint, opId: emailResolutions.opId, fields: emailResolutions.fields,
    }).from(emailResolutions).innerJoin(ops, eq(ops.opId, emailResolutions.opId))
      .where(and(eq(emailResolutions.state, 'waiting'), eq(ops.state, 'synced'))).all());
    for (const { fingerprint, opId, fields } of ready) {
      const row = and(eq(emailResolutions.fingerprint, fingerprint), eq(emailResolutions.opId, opId));
      try {
        await this.remote.resolveEmail(fingerprint, { op_id: opId, ...fields });
      } catch (error) {
        // Signed out, another account, or an erased ledger: nothing more for this flush.
        if (error instanceof StaleSessionError) return;
        if (retryable(error)) continue;
        if (!(error instanceof HttpError)) throw error;
        await this.run(({ db }) => db.update(emailResolutions).set({ state: 'failed', reason: error.message }).where(row).run());
        continue;
      }
      // Resolved for good: the server keeps these fields whatever happens to the entry.
      await this.run(({ db }) => db.delete(emailResolutions).where(row).run());
    }
  }

  // After a permanent failure: send again with the next sync.
  retry(fingerprint: string): Promise<void> {
    return this.run(async ({ db }) => {
      await db.update(emailResolutions).set({ state: 'waiting', reason: null }).where(eq(emailResolutions.fingerprint, fingerprint)).run();
    });
  }

  // Stops trying: the entry stays in the ledger, and the email shows in the inbox again.
  dismiss(fingerprint: string): Promise<void> {
    return this.run(async ({ db }) => {
      await db.delete(emailResolutions).where(and(eq(emailResolutions.fingerprint, fingerprint), eq(emailResolutions.state, 'failed'))).run();
    });
  }
}
