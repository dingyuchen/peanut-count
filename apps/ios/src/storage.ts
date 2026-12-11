import { DrizzleQueryError, and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import * as SQLite from 'expo-sqlite';
import migrations from '../drizzle/migrations';
import { LedgerClient, type LedgerDb } from './db/client';
import type { Runner } from './db/oplog';
import { StaleSessionError } from './net';
import {
  CONFLICT, PENDING, SENT, legacyImports, legacyScopes, preferences, statements as statementTable, type LegacyChoice, type LegacyOutcome, type Statement,
} from './db/schema';
import { formatDecimal, negate, parseDecimal } from './decimal';
import { createOp, posting, transaction, voidOp, type Op } from './ops';
import type { LedgerState } from './ledger/state';
import { today } from './present';
import type { SyncEngine } from './sync/engine';

export type { Statement, StatementRow } from './db/schema';

// The ledger is always stored with SQLCipher (see the expo-sqlite plugin in app.json).
// A random 256-bit key lives in the iOS Keychain; the file on disk is never plaintext.
const DATABASE = 'ledger.sqlite3';
const LEGACY_DATABASE = 'peanut-count.sqlite3';
const KEY_ITEM = 'peanut.ledger.key';
const LEGACY_DONE_ITEM = 'peanut.ledger.legacy-migrated';
// Set while an erase is under way, so an interrupted erase is finished before the next open.
const ERASING_ITEM = 'peanut.ledger.erasing';
const keychain: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK };

export class LockedLedgerError extends Error {}

let database: Promise<LedgerClient> | undefined;
let erasing: Promise<void> | undefined;
// Bumped by every erase. Work bound to an older ledger (see ledgerRunner) never touches
// the new one.
let ledgerGeneration = 0;

// The ledger this work was bound to has been erased since.
export class StaleLedgerError extends StaleSessionError {
  constructor() {
    super();
    this.message = 'The ledger on this iPhone was erased, so this change was not saved.';
  }
}

// expo-sqlite reports a missing file and a failed deletion with the same error code,
// so only the message tells them apart.
const isMissingFile = (error: unknown): boolean => error instanceof Error && /\bnot found\b/i.test(error.message);

// Deletes a database and its WAL files. A file that is already gone counts as deleted;
// any other failure is thrown. The main file goes first: until it is gone, its WAL may
// hold committed changes that are not in it yet. If a WAL file then survives, it must
// not meet a new database, so callers finish the deletion before opening again.
async function removeDatabaseFiles(name: string): Promise<void> {
  for (const file of [name, `${name}-wal`, `${name}-shm`]) {
    try {
      await SQLite.deleteDatabaseAsync(file);
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
  }
}

async function databaseKey(): Promise<string> {
  const stored = await SecureStore.getItemAsync(KEY_ITEM, keychain);
  if (stored !== null) {
    if (!/^[0-9a-f]{64}$/.test(stored)) throw new LockedLedgerError('The ledger key in the Keychain is damaged.');
    return stored;
  }
  const bytes = await Crypto.getRandomBytesAsync(32);
  const key = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  await SecureStore.setItemAsync(KEY_ITEM, key, keychain);
  return key;
}

async function requireCipher(db: SQLite.SQLiteDatabase): Promise<void> {
  const row = await db.getFirstAsync<{ cipher_version?: string }>('PRAGMA cipher_version');
  if (!row?.cipher_version) {
    // Refuse to fall back to plaintext if the app was built without SQLCipher.
    throw new Error('This build cannot encrypt the ledger. Rebuild the app with SQLCipher enabled.');
  }
}

// Builds before encryption wrote a plaintext file. Copy it into the encrypted
// database once, then delete it. A retry after an interruption starts the copy over.
async function migrateLegacy(key: string): Promise<void> {
  if (await SecureStore.getItemAsync(LEGACY_DONE_ITEM, keychain)) return;
  const legacy = await SQLite.openDatabaseAsync(LEGACY_DATABASE, { useNewConnection: true });
  try {
    await requireCipher(legacy);
    const found = await legacy.getFirstAsync<{ tables: number }>("SELECT count(*) AS tables FROM sqlite_master WHERE type = 'table'");
    if (found && found.tables > 0) {
      await removeDatabaseFiles(DATABASE);
      await legacy.execAsync('PRAGMA journal_mode = DELETE');
      await legacy.runAsync('ATTACH DATABASE ? AS encrypted KEY ?', `${SQLite.defaultDatabaseDirectory}/${DATABASE}`, `x'${key}'`);
      await legacy.getFirstAsync("SELECT sqlcipher_export('encrypted')");
      await legacy.execAsync('DETACH DATABASE encrypted');
    }
  } finally {
    await legacy.closeAsync();
  }
  await removeDatabaseFiles(LEGACY_DATABASE);
  await SecureStore.setItemAsync(LEGACY_DONE_ITEM, '1', keychain);
}

// Deletes the ledger files, then the key: a new key could never unlock a surviving
// ledger. The marker stays until both are gone, so an erase that stops part way is
// finished by the next open instead of leaving a stray WAL for a new database.
async function eraseFiles(): Promise<void> {
  await SecureStore.setItemAsync(ERASING_ITEM, '1', keychain);
  await removeDatabaseFiles(DATABASE);
  await SecureStore.deleteItemAsync(KEY_ITEM, keychain);
  await SecureStore.deleteItemAsync(ERASING_ITEM, keychain);
}

async function openEncrypted(): Promise<LedgerClient> {
  if (await SecureStore.getItemAsync(ERASING_ITEM, keychain)) await eraseFiles();
  const key = await databaseKey();
  await migrateLegacy(key);
  // A connection of its own: expo-sqlite would otherwise share its cached native
  // connection for this path and, in development builds, register it with DevTools,
  // whose queries would bypass LedgerClient's queue and could land inside a transaction.
  const client = await SQLite.openDatabaseAsync(DATABASE, { useNewConnection: true });
  try {
    // PRAGMA key must run before anything else touches the file.
    await client.execAsync(`PRAGMA key = "x'${key}'"`);
    await requireCipher(client);
    try {
      await client.getFirstAsync('SELECT count(*) FROM sqlite_master');
    } catch {
      throw new LockedLedgerError('This ledger cannot be unlocked with the key in this device\'s Keychain.');
    }
    // Migrations run inside a transaction, where the journal mode cannot change.
    await client.execAsync('PRAGMA journal_mode = WAL');
  } catch (error) {
    await client.closeAsync().catch(() => {});
    throw error;
  }
  const ledger = new LedgerClient(client);
  try {
    await ledger.migrate(migrations);
  } catch (error) {
    await ledger.close().catch(() => {});
    throw error;
  }
  return ledger;
}

function open(): Promise<LedgerClient> {
  // An open that starts during an erase waits for it, so it never reopens the old
  // file or reads a key that is about to be deleted.
  if (database) return database;
  const erased = erasing?.catch(() => {}) ?? Promise.resolve();
  const opening = erased.then(openEncrypted);
  database = opening;
  // Forget a failed open so the next call retries, unless an erase has already
  // replaced it: clearing a newer open would let two opens race to create the file.
  opening.catch(() => { if (database === opening) database = undefined; });
  return opening;
}

// Erase a ledger that can no longer be decrypted (for example, after its Keychain
// entry was lost) and start over with a new key. Overlapping calls share one erase.
export function eraseLocalLedger(): Promise<void> {
  ledgerGeneration += 1;
  erasing ??= (async () => {
    const previous = database;
    database = undefined;
    const ledger = await previous?.catch(() => null);
    // Queries already queued on the old connection finish before it closes. If it
    // cannot close, the deletion below fails rather than deleting an open file.
    await ledger?.close().catch(() => {});
    await eraseFiles();
  })().finally(() => { erasing = undefined; });
  return erasing;
}

// The stored form of a statement: only the fields the ledger keeps, in a fixed order,
// so two copies of the same import compare equal as JSON.
function encode({ id, source, currency, rows }: Statement): Statement {
  return {
    id, source, currency,
    rows: rows.map(({ date, description, amount, account }) => ({ date, description, amount, account })),
  };
}

const inScope = (scope: string) => eq(statementTable.scope, scope);
// Statements have no timestamp column; rowid order is import order.
const rowid = sql`rowid`;

// Drizzle wraps driver errors in a message with the full SQL and its bound values,
// which include ledger contents. The app shows error messages on screen, so pass on
// the driver's own error instead.
function driverError(error: unknown): unknown {
  return error instanceof DrizzleQueryError && error.cause instanceof Error ? error.cause : error;
}

// Closes the ledger; the next use opens it again, as after a relaunch.
export async function closeLedger(): Promise<void> {
  const previous = database;
  database = undefined;
  const ledger = await previous?.catch(() => null);
  await ledger?.close();
}

// A Runner bound to the ledger as it is now: after an erase it refuses all work, so a
// late sync answer or edit for the erased ledger is never written to the new one.
export function ledgerRunner(): Runner {
  const generation = ledgerGeneration;
  return (work) => {
    if (generation !== ledgerGeneration) return Promise.reject(new StaleLedgerError());
    return withLedger(work);
  };
}

// Runs work on the open ledger. This is the Runner the op log and queries use.
export async function withLedger<T>(work: (ledger: LedgerClient) => Promise<T>): Promise<T> {
  const ledger = await open();
  try {
    return await work(ledger);
  } catch (error) {
    throw driverError(error);
  }
}

// Since the op log, imported statements are kept in one scope. Each row becomes a
// transaction through the outbox; the statement record (the marker) only remembers the
// PDF, so the same file is never imported twice. The marker is written in the same
// transaction as the ops, so a PDF is either fully imported or not at all.
export const IMPORT_SCOPE = 'ledger';
// The ledger kept on the device without an account, before the op log.
export const DEVICE_SCOPE = 'device';
const ARCHIVED = sql`${statementTable.scope} LIKE 'archive:%'`;

export function statements(scope: string): Promise<Statement[]> {
  return withLedger(async ({ db }) => {
    const records = await db.select({ body: statementTable.body }).from(statementTable)
      .where(inScope(scope)).orderBy(desc(rowid)).all();
    return records.map(({ body }) => body);
  });
}

export function isImported(id: string): Promise<boolean> {
  return withLedger(async ({ db }) => {
    const found = await db.select({ id: statementTable.id }).from(statementTable)
      .where(and(eq(statementTable.id, id), inScope(IMPORT_SCOPE))).get();
    return found !== undefined;
  });
}

export function addStatement(scope: string, statement: Statement): Promise<void> {
  return withLedger(async ({ db }) => {
    const inserted = await db.insert(statementTable)
      .values({ scope, id: statement.id, body: encode(statement), pending: SENT })
      .onConflictDoNothing().returning({ id: statementTable.id }).all();
    if (inserted.length === 0) {
      throw new AlreadyImportedError();
    }
  });
}

export class AlreadyImportedError extends Error {
  constructor() {
    super('This PDF is already in this ledger.');
  }
}

// Writes the ledger's marker for a PDF inside an op transaction. Throws when the PDF is
// already there, which rolls the ops back with it.
async function claim(tx: LedgerDb, statement: Statement): Promise<void> {
  const inserted = await tx.insert(statementTable)
    .values({ scope: IMPORT_SCOPE, id: statement.id, body: encode(statement), pending: SENT })
    .onConflictDoNothing().returning({ id: statementTable.id }).all();
  if (inserted.length === 0) throw new AlreadyImportedError();
}

// The transactions a statement adds: each row moves its amount between the statement
// account and the row's counter-account.
export function statementOps(statement: Statement): Op[] {
  return statement.rows.map((row) => createOp(transaction({
    date: row.date, narration: row.description,
    meta: { source: 'statement', statement: statement.id },
    postings: [
      posting(statement.source, row.amount, statement.currency),
      posting(row.account, formatDecimal(negate(parseDecimal(row.amount))), statement.currency),
    ],
  })));
}

// Imports a reviewed statement: its transactions go through the outbox like manual
// entries, and are checked the same way first.
export async function importStatement(engine: SyncEngine, statement: Statement): Promise<void> {
  if (await isImported(statement.id)) throw new AlreadyImportedError();
  await engine.submit(() => statementOps(statement), { within: (tx) => claim(tx, statement) });
}

// --- Earlier ledgers ------------------------------------------------------------------
//
// Before the op log, statements lived in scopes: `device` for the ledger kept without an
// account, and one scope per account of the old sync server. They are left exactly as
// they were (rows, upload state, conflicts). The user links the ones that belong to the
// account they sign in to; only linked scopes become ops. Each statement is converted in
// one transaction with its ops, the ledger's marker and its outcome row, so an app that
// is killed part way resumes without duplicating anything.

// Profile of the old sync server's last signed-in account, to name its scope.
const OLD_PROFILE_ITEM = 'peanut.account';

export interface EarlierStatement {
  id: string;
  source: string;
  currency: string;
  rows: number;
  first: string | null;
  last: string | null;
  // Upload state on the old sync server.
  state: 'sent' | 'not uploaded' | 'differs from the server';
  outcome: LegacyOutcome | null;
  reason: string | null;
}

export interface EarlierLedger {
  scope: string;
  label: string;
  choice: LegacyChoice | null;
  statements: EarlierStatement[];
}

const sameBody = (a: Statement, b: Statement) => JSON.stringify(encode(a)) === JSON.stringify(encode(b));
const legacyRows = and(sql`${statementTable.scope} NOT LIKE 'archive:%'`, ne(statementTable.scope, IMPORT_SCOPE));

async function oldProfile(): Promise<{ scope: string; server: string; username: string } | null> {
  try {
    const stored = await SecureStore.getItemAsync(OLD_PROFILE_ITEM);
    return stored ? JSON.parse(stored) as { scope: string; server: string; username: string } : null;
  } catch {
    return null;
  }
}

// Every earlier ledger on this device with its statements and what became of each.
export async function earlierLedgers(): Promise<EarlierLedger[]> {
  const profile = await oldProfile();
  const [rows, choices, outcomes] = await withLedger(async ({ db }) => Promise.all([
    db.select({ scope: statementTable.scope, body: statementTable.body, pending: statementTable.pending })
      .from(statementTable).where(legacyRows).orderBy(asc(rowid)).all(),
    db.select().from(legacyScopes).all(),
    db.select().from(legacyImports).all(),
  ]));
  const choiceOf = new Map(choices.map(({ scope, choice }) => [scope, choice]));
  const outcomeOf = new Map(outcomes.map((row) => [`${row.scope}\u0000${row.id}`, row]));
  const ledgers = new Map<string, EarlierLedger>();
  for (const { scope, body, pending } of rows) {
    let ledger = ledgers.get(scope);
    if (!ledger) {
      let host = '';
      try { host = profile ? new URL(profile.server).host : ''; } catch { host = ''; }
      const label = scope === DEVICE_SCOPE ? 'Kept on this iPhone'
        : profile?.scope === scope ? `${profile.username} on ${host || 'the old sync server'}` : 'An account on the old sync server';
      ledger = { scope, label, choice: choiceOf.get(scope) ?? null, statements: [] };
      ledgers.set(scope, ledger);
    }
    const dates = body.rows.map((row) => row.date).sort();
    const outcome = outcomeOf.get(`${scope}\u0000${body.id}`);
    ledger.statements.push({
      id: body.id, source: body.source, currency: body.currency, rows: body.rows.length,
      first: dates[0] ?? null, last: dates.at(-1) ?? null,
      state: pending === CONFLICT ? 'differs from the server' : pending === PENDING ? 'not uploaded' : 'sent',
      outcome: outcome?.outcome ?? null, reason: outcome?.reason ?? null,
    });
  }
  return [...ledgers.values()];
}

// Earlier ledgers the user has not linked or kept yet.
export async function undecidedLedgers(): Promise<EarlierLedger[]> {
  return (await earlierLedgers()).filter((ledger) => ledger.choice === null);
}

// The account this device's ledger syncs with (an app setting holding its user id). Its
// ops never go to another account.
export const BOUND_USER = 'sync.user';

export class BoundElsewhereError extends Error {
  constructor() {
    super('This iPhone’s ledger belongs to another account.');
    this.name = 'BoundElsewhereError';
  }
}

const boundUser = (db: LedgerDb) => db.select({ value: preferences.value }).from(preferences).where(eq(preferences.key, BOUND_USER));

// Records which earlier ledgers to link to this ledger and which to keep as they are.
// Signed in, the choices are for `destination` (a user id): they are written with it, in
// the same transaction that binds this ledger to that account, before anything is
// converted. So an interrupted conversion resumes for that account only, and another
// account that signs in later finds the ledger bound to the first, not the scopes decided.
// Signed out (null), they stay on this iPhone until the first sign-in binds the ledger.
export function chooseEarlierLedgers(choices: ReadonlyMap<string, LegacyChoice>, destination: string | null = null): Promise<void> {
  return withLedger((ledger) => ledger.transaction(async (tx) => {
    if (destination !== null) {
      const bound = (await boundUser(tx).get())?.value;
      if (bound !== undefined && bound !== destination) throw new BoundElsewhereError();
      await tx.insert(preferences).values({ key: BOUND_USER, value: destination })
        .onConflictDoUpdate({ target: preferences.key, set: { value: destination } }).run();
    }
    for (const [scope, choice] of choices) {
      await tx.insert(legacyScopes).values({ scope, choice, destination })
        .onConflictDoUpdate({ target: legacyScopes.scope, set: { choice, destination } }).run();
    }
  }));
}

export interface LinkReport {
  imported: number;
  failed: number;
  divergent: number;
}

// Converts every statement of the linked scopes that has no outcome yet: those linked
// signed out, and those linked for the account this ledger is bound to. Safe to call
// again at any time: the outcome rows say what is done. Statements whose rows fail the
// checks are recorded as failed (see retryEarlier); copies of one PDF with different rows
// wait in review (see keepCopy).
export async function linkEarlier(engine: SyncEngine): Promise<LinkReport> {
  const report: LinkReport = { imported: 0, failed: 0, divergent: 0 };
  const { copies, decided } = await withLedger(async ({ db }) => {
    const linked = db.select({ scope: legacyScopes.scope }).from(legacyScopes).where(and(eq(legacyScopes.choice, 'linked'),
      sql`(${legacyScopes.destination} IS NULL OR ${legacyScopes.destination} = (${boundUser(db)}))`));
    const [copies, decided] = await Promise.all([
      db.select({ scope: statementTable.scope, body: statementTable.body, pending: statementTable.pending }).from(statementTable)
        .where(inArray(statementTable.scope, linked)).orderBy(asc(rowid)).all(),
      db.select({ scope: legacyImports.scope, id: legacyImports.id, outcome: legacyImports.outcome }).from(legacyImports).all(),
    ]);
    return { copies, decided };
  });
  const done = new Set(decided.map(({ scope, id }) => `${scope}\u0000${id}`));
  const inReview = new Set(decided.filter(({ outcome }) => outcome === 'divergent').map(({ id }) => id));
  const byId = new Map<string, typeof copies>();
  for (const copy of copies) {
    if (done.has(`${copy.scope}\u0000${copy.body.id}`)) continue;
    byId.set(copy.body.id, [...(byId.get(copy.body.id) ?? []), copy]);
  }
  for (const [id, group] of byId) {
    const record = (tx: LedgerDb, outcome: (scope: string, index: number) => LegacyOutcome, reason: string | null = null) =>
      tx.insert(legacyImports).values(group.map(({ scope }, index) => ({ scope, id, outcome: outcome(scope, index), reason })))
        .onConflictDoUpdate({ target: [legacyImports.scope, legacyImports.id], set: { outcome: sql`excluded.outcome`, reason: sql`excluded.reason` } }).run();
    const write = (outcome: LegacyOutcome, reason: string | null = null) =>
      withLedger((ledger) => ledger.transaction((tx) => record(tx, () => outcome, reason)));
    const first = group[0].body;
    const agree = group.every(({ body }) => sameBody(body, first));
    // A copy that already differed from the old server's copy is never picked silently.
    if (inReview.has(id) || !agree || group.some(({ pending }) => pending === CONFLICT)) {
      await write('divergent', agree && !inReview.has(id)
        ? 'This copy differed from the copy on the old sync server.' : 'Copies of this PDF have different rows.');
      report.divergent += group.length;
      continue;
    }
    // Two tries: if the PDF turns out to be in the ledger already, compare with that copy.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const marker = await withLedger(async ({ db }) => (await db.select({ body: statementTable.body }).from(statementTable)
        .where(and(inScope(IMPORT_SCOPE), eq(statementTable.id, id))).get())?.body);
      if (marker) {
        if (sameBody(marker, first)) await write('duplicate');
        else {
          await write('divergent', 'The ledger already has this PDF with different rows.');
          report.divergent += group.length;
        }
        break;
      }
      try {
        await engine.submit(() => statementOps(first), {
          within: async (tx) => {
            await claim(tx, first);
            await record(tx, (_, index) => (index === 0 ? 'imported' : 'duplicate'));
          },
        });
        report.imported += 1;
        break;
      } catch (error) {
        if (error instanceof AlreadyImportedError) continue;
        await write('failed', error instanceof Error ? error.message : String(error));
        report.failed += 1;
        break;
      }
    }
  }
  return report;
}

// Tries the statements that failed again (for example after an account they need was
// opened), or one scope's only.
export async function retryEarlier(engine: SyncEngine, scope?: string): Promise<LinkReport> {
  await withLedger(({ db }) => db.delete(legacyImports)
    .where(and(eq(legacyImports.outcome, 'failed'), scope ? eq(legacyImports.scope, scope) : undefined)).run());
  return linkEarlier(engine);
}

export interface CopyChoice {
  // `ledger` for the copy already imported, otherwise the earlier ledger's scope.
  scope: string;
  statement: Statement;
}

// Copies of one PDF waiting for the user to pick one: the ledger's, if imported, first.
export async function divergentCopies(): Promise<{ id: string; copies: CopyChoice[] }[]> {
  return withLedger(async ({ db }) => {
    const waiting = await db.select({ scope: legacyImports.scope, id: legacyImports.id }).from(legacyImports)
      .where(eq(legacyImports.outcome, 'divergent')).all();
    const groups = new Map<string, CopyChoice[]>();
    for (const { scope, id } of waiting) {
      const copies = groups.get(id) ?? [];
      if (!copies.length) {
        const marker = await db.select({ body: statementTable.body }).from(statementTable)
          .where(and(inScope(IMPORT_SCOPE), eq(statementTable.id, id))).get();
        if (marker) copies.push({ scope: IMPORT_SCOPE, statement: marker.body });
      }
      const copy = await db.select({ body: statementTable.body }).from(statementTable)
        .where(and(inScope(scope), eq(statementTable.id, id))).get();
      if (copy) copies.push({ scope, statement: copy.body });
      groups.set(id, copies);
    }
    return [...groups].map(([id, copies]) => ({ id, copies }));
  });
}

// Settles copies of one PDF: `scope` names the copy to keep (IMPORT_SCOPE for the one
// already imported), or null to leave the PDF out. The other copies are dismissed. Keeping
// an earlier copy instead of an imported one reverses the imported entries and adds the
// kept copy's, in one transaction.
export async function keepCopy(engine: SyncEngine, id: string, scope: string | null): Promise<void> {
  const groups = await divergentCopies();
  const group = groups.find((candidate) => candidate.id === id);
  if (!group) return;
  const others = group.copies.filter((copy) => copy.scope !== IMPORT_SCOPE);
  const settle = (tx: LedgerDb, kept: string | null) => tx.update(legacyImports)
    .set({ outcome: sql`CASE WHEN ${legacyImports.scope} = ${kept ?? ''} THEN 'imported' ELSE 'dismissed' END`, reason: null })
    .where(and(eq(legacyImports.id, id), eq(legacyImports.outcome, 'divergent'), inArray(legacyImports.scope, others.map((copy) => copy.scope)))).run();
  const chosen = group.copies.find((copy) => copy.scope === scope);
  if (!chosen || chosen.scope === IMPORT_SCOPE) {
    await withLedger((ledger) => ledger.transaction((tx) => settle(tx, null)));
    return;
  }
  const marker = group.copies.find((copy) => copy.scope === IMPORT_SCOPE);
  // The entries the imported copy has in effect now: its transactions that are still active
  // and not reversed. Earlier replacements already reversed or voided theirs, and a target
  // is never reversed twice. Confirmed entries are reversed, drafts voided (OPS.md: only
  // drafts can be voided).
  const undo = (state: LedgerState): Op[] => state.directives().flatMap((directive) => {
    const { entry } = directive;
    if (directive.status !== 'active' || entry.type !== 'transaction' || entry.meta?.statement !== id) return [];
    if (state.isReversed(directive.id)) return [];
    return [entry.flag === '!' ? voidOp(directive.id) : createOp({ type: 'reverse', date: today(), target: directive.id })];
  });
  await engine.submit((state) => [...(marker ? undo(state) : []), ...statementOps(chosen.statement)], {
    within: async (tx) => {
      if (marker) {
        const replaced = await tx.update(statementTable).set({ body: encode(chosen.statement) })
          .where(and(inScope(IMPORT_SCOPE), eq(statementTable.id, id), sql`${statementTable.body} = ${JSON.stringify(encode(marker.statement))}`))
          .returning({ id: statementTable.id }).all();
        if (!replaced.length) throw new Error('This PDF changed meanwhile. Open review again.');
      } else await claim(tx, chosen.statement);
      await settle(tx, chosen.scope);
    },
  });
}
