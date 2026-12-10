import { DrizzleQueryError, and, asc, desc, eq, ne, sql } from 'drizzle-orm';
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import * as SQLite from 'expo-sqlite';
import migrations from '../drizzle/migrations';
import { LedgerClient } from './db/client';
import { SENT, preferences, statements as statementTable, type Statement } from './db/schema';
import { formatDecimal, negate, parseDecimal } from './decimal';
import { createOp, posting, transaction, type Op } from './ops';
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
// transaction through the outbox; the statement record only remembers the PDF so the
// same file is never imported twice.
export const IMPORT_SCOPE = 'ledger';
const MIGRATED = 'statements.migrated-to-ops';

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
      .where(and(eq(statementTable.id, id), sql`${statementTable.scope} NOT LIKE 'archive:%'`)).get();
    return found !== undefined;
  });
}

export function addStatement(scope: string, statement: Statement): Promise<void> {
  return withLedger(async ({ db }) => {
    const inserted = await db.insert(statementTable)
      .values({ scope, id: statement.id, body: encode(statement), pending: SENT })
      .onConflictDoNothing().returning({ id: statementTable.id }).all();
    if (inserted.length === 0) {
      throw new Error('This PDF is already in this ledger.');
    }
  });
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
  if (await isImported(statement.id)) throw new Error('This PDF is already in this ledger.');
  await engine.submit(() => statementOps(statement));
  await addStatement(IMPORT_SCOPE, statement);
}

// Statements imported before the op log (on this device or from the old sync server)
// become create ops once. A PDF that appears in several scopes is imported once.
// Returns how many statements could not be converted (their rows fail the checks).
export async function migrateStatements(engine: SyncEngine): Promise<number> {
  const done = await withLedger(async ({ db }) =>
    (await db.select({ value: preferences.value }).from(preferences).where(eq(preferences.key, MIGRATED)).get())?.value);
  if (done) return 0;
  const legacy = await withLedger(async ({ db }) => db.select({ scope: statementTable.scope, body: statementTable.body })
    .from(statementTable).where(and(sql`${statementTable.scope} NOT LIKE 'archive:%'`, ne(statementTable.scope, IMPORT_SCOPE)))
    .orderBy(asc(rowid)).all());
  const seen = new Set<string>();
  let failed = 0;
  for (const { body } of legacy) {
    if (seen.has(body.id)) continue;
    seen.add(body.id);
    try {
      await engine.submit(() => statementOps(body));
      await withLedger(({ db }) => db.insert(statementTable).values({ scope: IMPORT_SCOPE, id: body.id, body: encode(body), pending: SENT })
        .onConflictDoNothing().run());
    } catch {
      failed += 1;
    }
  }
  await withLedger(({ db }) => db.insert(preferences).values({ key: MIGRATED, value: '1' })
    .onConflictDoUpdate({ target: preferences.key, set: { value: '1' } }).run());
  return failed;
}
