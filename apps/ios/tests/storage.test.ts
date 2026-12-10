import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, test } from 'node:test';
import { eq } from 'drizzle-orm';
import * as SecureStore from 'expo-secure-store';
import * as SQLite from 'expo-sqlite';
import { defaultDatabaseDirectory, openDatabaseAsync } from 'expo-sqlite';
import migrations from '../drizzle/migrations';
import { LedgerClient, type LedgerDb } from '../src/db/client.ts';
import { preferences } from '../src/db/schema.ts';
import { OpLog } from '../src/db/oplog.ts';
import type { Op } from '../src/ops.ts';
import * as storage from '../src/storage.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import type { Statement } from '../src/storage.ts';

const LEDGER = path.join(defaultDatabaseDirectory, 'ledger.sqlite3');

const statement = (id: string, account = 'Expenses:Dining'): Statement => ({
  id, source: 'Assets:Checking', currency: 'USD',
  rows: [{ date: '2026-11-02', description: 'Lunch', amount: '-12.00', account }],
});

function inspect<T>(query: string): T {
  const db = new DatabaseSync(LEDGER);
  try { return db.prepare(query).get() as T; } finally { db.close(); }
}

// Reads and writes a preference, as probes of whether the ledger was erased.
const preferenceProbe = new OpLog(storage.withLedger);
const loadMode = () => preferenceProbe.preference('mode');
const saveMode = (value: string) => preferenceProbe.setPreference('mode', value);

beforeEach(() => storage.eraseLocalLedger());

test('stores, deduplicates, and lists statements newest first', async () => {
  await storage.addStatement('device', statement('a'));
  // Fields outside the stored shape are dropped, so copies compare equal as JSON.
  await storage.addStatement('device', { ...statement('b'), extra: 'dropped' } as Statement);
  await assert.rejects(storage.addStatement('device', statement('a')), /already in this ledger/);
  assert.deepEqual((await storage.statements('device')).map(({ id }) => id), ['b', 'a']);
  assert.deepEqual(await storage.statements('elsewhere'), []);
  assert.equal(inspect<{ body: string }>("SELECT body FROM statements WHERE id = 'b'").body, JSON.stringify(statement('b')));
});

test('statements from before the op log become create ops in the outbox, once per PDF', async () => {
  await storage.addStatement('device', statement('a'));
  // The same PDF uploaded to the old sync server, an archived copy, and a second PDF.
  await storage.addStatement('server-scope', statement('a'));
  await storage.addStatement('archive:x:1', statement('z'));
  await storage.addStatement('server-scope', { ...statement('b', 'Expenses:Groceries'), rows: [
    { date: '2026-11-03', description: 'Market', amount: '-30.10', account: 'Expenses:Groceries' },
    { date: '2026-11-04', description: 'Refund', amount: '5.00', account: 'Expenses:Groceries' },
  ] });
  const engine = new SyncEngine(new OpLog(storage.withLedger));
  assert.equal(await storage.migrateStatements(engine), 0);
  assert.equal(await storage.migrateStatements(engine), 0, 'the second run does nothing');
  const log = await new OpLog(storage.withLedger).all();
  const entries = log.map(({ body }) => (body as Op & { op: 'create' }).entry);
  assert.deepEqual(entries.filter((entry) => entry.type === 'open').map((entry) => entry.type === 'open' && entry.account),
    ['Assets:Checking', 'Expenses:Dining', 'Expenses:Groceries']);
  const moves = entries.flatMap((entry) => (entry.type === 'transaction'
    ? [[entry.narration, entry.meta?.statement, ...entry.postings.map((line) => `${line.account} ${line.units.number}`)]] : []));
  assert.deepEqual(moves, [
    ['Lunch', 'a', 'Assets:Checking -12.00', 'Expenses:Dining 12'],
    ['Market', 'b', 'Assets:Checking -30.10', 'Expenses:Groceries 30.1'],
    ['Refund', 'b', 'Assets:Checking 5.00', 'Expenses:Groceries -5'],
  ]);
  assert.ok(log.every(({ state }) => state === 'pending'));
  assert.equal(await storage.isImported('a'), true);
  assert.equal(await storage.isImported('z'), false, 'archived copies are not imports');
  await assert.rejects(storage.importStatement(engine, statement('a')), /already in this ledger/);
});

test('adopts a ledger created before Drizzle', async () => {
  const old = statement('old');
  const db = new DatabaseSync(LEDGER);
  db.exec(`
    CREATE TABLE statements (scope TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, pending INTEGER NOT NULL, PRIMARY KEY (scope, id));
    CREATE TABLE preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE cursors (scope TEXT PRIMARY KEY, after INTEGER NOT NULL);
  `);
  db.prepare('INSERT INTO statements VALUES (?, ?, ?, ?)').run('device', 'old', JSON.stringify(old), 0);
  db.prepare("INSERT INTO preferences VALUES ('mode', 'synced')").run();
  db.prepare("INSERT INTO cursors VALUES ('s', 7)").run();
  db.close();

  assert.deepEqual(await storage.statements('device'), [old]);
  assert.equal(await new OpLog(storage.withLedger).preference('mode'), 'synced');
  await storage.addStatement('device', statement('new'));
  assert.deepEqual((await storage.statements('device')).map(({ id }) => id), ['new', 'old']);
  assert.equal(inspect<{ n: number }>('SELECT count(*) AS n FROM __drizzle_migrations').n, 2);
});

test('an erase waits for queued work and delays new opens until it finishes', async () => {
  await saveMode('synced');
  const [before, , after] = await Promise.all([loadMode(), storage.eraseLocalLedger(), loadMode()]);
  assert.equal(before, 'synced');
  assert.equal(after, undefined);
  await Promise.all([storage.eraseLocalLedger(), storage.eraseLocalLedger()]);
  assert.equal(await loadMode(), undefined);
});

test('a failed open during an erase does not start a second open', async () => {
  // A damaged Keychain entry makes the pending open fail with LockedLedgerError.
  await SecureStore.setItemAsync('peanut.ledger.key', 'damaged');
  const keyWrites = () => (SecureStore as unknown as { writes: string[] }).writes.filter((key) => key === 'peanut.ledger.key').length;
  const before = keyWrites();
  const failing = loadMode();
  const erase = storage.eraseLocalLedger();
  const replacement = loadMode();
  await assert.rejects(failing, storage.LockedLedgerError);
  // The failed open must not clear the replacement scheduled during the erase.
  const again = loadMode();
  await erase;
  assert.deepEqual(await Promise.all([replacement, again]), [undefined, undefined]);
  assert.equal(keyWrites() - before, 1, 'exactly one new key is created');
});

const sqliteDouble = SQLite as unknown as { failDeletes: Set<string>; deletions: string[] };

async function eraseFailing(file: string): Promise<string[]> {
  sqliteDouble.deletions.length = 0;
  sqliteDouble.failDeletes.add(file);
  try {
    await assert.rejects(storage.eraseLocalLedger(), /Unable to delete/);
  } finally {
    sqliteDouble.failDeletes.clear();
  }
  return [...sqliteDouble.deletions];
}

test('a failed erase keeps the WAL with the ledger, and the next open finishes the erase', async () => {
  await saveMode('synced');
  const key = await SecureStore.getItemAsync('peanut.ledger.key');
  // Committed changes may still be in the WAL, so it is not touched until the main file is gone.
  assert.deepEqual(await eraseFailing('ledger.sqlite3'), ['ledger.sqlite3']);
  assert.equal(fs.existsSync(LEDGER), true);
  assert.equal(await SecureStore.getItemAsync('peanut.ledger.key'), key);
  // The user asked to erase, so the next open completes it before opening anything.
  assert.equal(await loadMode(), undefined);
  assert.notEqual(await SecureStore.getItemAsync('peanut.ledger.key'), key);
  assert.equal(await SecureStore.getItemAsync('peanut.ledger.erasing'), null);
});

test('a WAL left by an interrupted erase is deleted before a new ledger is created', async () => {
  await saveMode('synced');
  assert.deepEqual(await eraseFailing('ledger.sqlite3-wal'), ['ledger.sqlite3', 'ledger.sqlite3-wal']);
  assert.equal(fs.existsSync(LEDGER), false);
  sqliteDouble.deletions.length = 0;
  assert.equal(await loadMode(), undefined);
  assert.deepEqual(sqliteDouble.deletions.slice(0, 3), ['ledger.sqlite3', 'ledger.sqlite3-wal', 'ledger.sqlite3-shm']);
  assert.equal(await SecureStore.getItemAsync('peanut.ledger.erasing'), null);
});

test('concurrent calls all complete', async () => {
  const ids = Array.from({ length: 20 }, (_, index) => `c${index}`);
  await Promise.all(ids.map((id) => storage.addStatement('device', statement(id))));
  const [listed, imported] = await Promise.all([storage.statements('device'), storage.isImported('c3')]);
  assert.deepEqual(listed.map(({ id }) => id), [...ids].reverse());
  assert.equal(imported, true);
});

test('a transaction holds the connection until it ends', async () => {
  const client = new LedgerClient(await openDatabaseAsync('client.sqlite3'));
  try {
    await client.migrate(migrations);
    await client.migrate(migrations);
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const failing = client.transaction(async (tx) => {
      await tx.insert(preferences).values({ key: 'inside', value: '1' }).run();
      await paused;
      throw new Error('abort');
    });
    // Queued while the transaction is open. It must not join the transaction and be rolled back with it.
    const outside = client.db.insert(preferences).values({ key: 'outside', value: '1' }).run();
    release();
    await assert.rejects(failing, /abort/);
    await outside;
    const keys = await client.db.select({ key: preferences.key }).from(preferences).all();
    assert.deepEqual(keys.map(({ key }) => key), ['outside']);
    assert.equal(await client.db.select().from(preferences).where(eq(preferences.key, 'inside')).get(), undefined);
    // Concurrent reads inside a transaction share cached statements without mixing rows.
    await client.db.insert(preferences).values([{ key: 'a', value: '1' }, { key: 'b', value: '2' }]).run();
    const [a, b] = await client.transaction((tx) => Promise.all(['a', 'b'].map((key) =>
      tx.select().from(preferences).where(eq(preferences.key, key)).all())));
    assert.deepEqual([a, b], [[{ key: 'a', value: '1' }], [{ key: 'b', value: '2' }]]);
    // A rejected Promise.all must not leave sibling writes to run after ROLLBACK.
    await assert.rejects(client.transaction((tx) => Promise.all([
      tx.insert(preferences).values({ key: 'a', value: 'duplicate' }).run(),
      ...['x', 'y', 'z'].map((key) => tx.insert(preferences).values({ key, value: '1' }).run()),
    ])), (error: Error) => /UNIQUE/.test(String(error.cause)));
    const after = await client.db.select({ key: preferences.key }).from(preferences).all();
    assert.deepEqual(after.map(({ key }) => key).sort(), ['a', 'b', 'outside']);
    // A query on a transaction that has ended is refused.
    let leaked!: LedgerDb;
    await client.transaction(async (tx) => { leaked = tx; });
    await assert.rejects(leaked.select().from(preferences).all(), (error: Error) => /already ended/.test(String(error.cause)));
    // Drizzle's queue-bypassing transaction and batch helpers are not available.
    assert.throws(() => (client.db as unknown as { transaction(): void }).transaction(), /LedgerClient.transaction/);
  } finally {
    await client.close();
    fs.rmSync(path.join(defaultDatabaseDirectory, 'client.sqlite3'), { force: true });
  }
});
