// Saving the entry sheet: a new entry, an edited draft, a corrected rejected change, or
// an unparsed email filled in. Each sheet saves at most once, however often Save is
// tapped while the first save is still being written.

import type { OpRecord } from './db/oplog';
import type { ResolutionFields } from './db/schema';
import { entryOf, type EntryForm } from './entryForm';
import { amendOp, createOp, readOp, transaction } from './ops';
import type { UnparsedEmail } from './remote';
import { correctResolution, writeResolution } from './resolutions';
import type { SyncEngine } from './sync/engine';
import type { Draft } from './useLedger';

export type Sheet =
  | { kind: 'new'; initial: EntryForm }
  | { kind: 'edit'; draft: Draft; initial: EntryForm }
  | { kind: 'rejected'; op: OpRecord; initial: EntryForm }
  | { kind: 'email'; email: UnparsedEmail; initial: EntryForm };

// What a filled-in email tells the server (C4 resolve).
export const resolutionFields = (form: EntryForm): ResolutionFields => ({
  date: form.date.trim(), amount: form.amount.trim(), currency: form.currency.trim(), merchant: form.payee.trim(),
  account: form.source.trim(), category: form.category.trim(),
});

export class SheetSaver {
  // Sheets with a save under way, and sheets already saved. Checked and set before the
  // first await, so a second tap can never start a second write.
  private readonly busy = new WeakSet<Sheet>();
  private readonly saved = new WeakSet<Sheet>();

  saving(sheet: Sheet): boolean {
    return this.busy.has(sheet);
  }

  // Saves the sheet. Returns false, without writing, if it is already saving or saved.
  async save(engine: SyncEngine, sheet: Sheet, form: EntryForm, flag: '*' | '!'): Promise<boolean> {
    if (this.busy.has(sheet) || this.saved.has(sheet)) return false;
    this.busy.add(sheet);
    try {
      await write(engine, sheet, form, flag);
      this.saved.add(sheet);
      return true;
    } finally {
      this.busy.delete(sheet);
    }
  }
}

async function write(engine: SyncEngine, sheet: Sheet, form: EntryForm, flag: '*' | '!'): Promise<void> {
  const fields = resolutionFields(form);
  switch (sheet.kind) {
    case 'new':
      await engine.submit(() => [createOp(entryOf(form, flag))]);
      return;
    case 'edit':
      // An ordinary amend, also for an entry made from an email: the email is resolved by
      // its create, with the create's fields, and a completed resolve never changes.
      await engine.submit(() => [amendOp(sheet.draft.id, entryOf(form, flag, sheet.draft.entry))]);
      return;
    case 'rejected': {
      // The corrected entry replaces the rejected op in one transaction; an email
      // resolution waiting for the old op follows the new one, with the new fields.
      const old = readOp(sheet.op.body);
      await engine.submit(() => [createOp(entryOf(form, flag, old.op === 'create' && old.entry.type === 'transaction' ? old.entry : undefined))], {
        replaces: [sheet.op.opId],
        within: async (tx, opIds) => correctResolution(tx, opIds.at(-1)!, fields),
      });
      return;
    }
    case 'email': {
      const { email } = sheet;
      await engine.submit(() => [createOp(entryOf(form, flag, transaction({
        date: form.date, narration: email.subject ?? 'Email', meta: { email_fingerprint: email.fingerprint }, postings: [],
      })))], {
        within: (tx, opIds) => writeResolution(tx, email.fingerprint, opIds.at(-1)!, fields),
      });
    }
  }
}
