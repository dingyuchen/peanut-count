// Filled-in emails waiting to be resolved on the server (C4). C4's resolve answers 409
// stale_target until the entry's op is on the server, so each resolution is kept as a row
// keyed by the email's fingerprint and sent after the sync that commits its op.
//
// - The row is written in the same transaction as the entry's op (see `write`), so there
//   is never an entry without its resolution or the other way round, and an email can be
//   filled in once.
// - When a rejected op is replaced, the row follows the new op (OpLog.append); when it is
//   discarded, the row goes too and the email is back in the inbox (OpLog.discard).
// - A send deletes only the version it sent: if the user changed the entry meanwhile, the
//   newer version stays to be sent next time.
// - A permanent refusal (a 4xx other than 409) is kept as `failed`, with the reason, for
//   the user to try again or dismiss.

import { and, eq, sql } from 'drizzle-orm';
import type { LedgerDb } from './db/client';
import type { Runner } from './db/oplog';
import { emailResolutions, ops, type ResolutionFields } from './db/schema';
import { HttpError, NetworkError } from './net';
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

// In the transaction that changes an entry: the resolution waiting for it, if any, now
// carries the corrected fields.
export async function updateResolution(tx: LedgerDb, opId: string, fields: ResolutionFields): Promise<void> {
  await tx.update(emailResolutions).set({ fields, state: 'waiting', reason: null }).where(eq(emailResolutions.opId, opId)).run();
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
      // Only the version that was sent: an edit made while the request ran stays queued.
      const sent = and(eq(emailResolutions.fingerprint, fingerprint), eq(emailResolutions.opId, opId),
        sql`${emailResolutions.fields} = ${JSON.stringify(fields)}`);
      try {
        await this.remote.resolveEmail(fingerprint, { op_id: opId, ...fields });
        await this.run(({ db }) => db.delete(emailResolutions).where(sent).run());
      } catch (error) {
        // Not there yet (409), offline or a server failure: the next sync tries again.
        if (error instanceof NetworkError || (error instanceof HttpError && (error.status === 409 || error.status === 429 || error.status >= 500))) continue;
        if (!(error instanceof HttpError)) throw error;
        await this.run(({ db }) => db.update(emailResolutions).set({ state: 'failed', reason: error.message }).where(sent).run());
      }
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
