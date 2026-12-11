import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, test } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import * as SecureStore from 'expo-secure-store';
import * as SQLite from 'expo-sqlite';
import { defaultDatabaseDirectory, openDatabaseAsync } from 'expo-sqlite';
import migrations from '../drizzle/migrations';
import { LedgerClient, type LedgerDb } from '../src/db/client.ts';
import { CONFLICT, PENDING, preferences, statements as statementTable } from '../src/db/schema.ts';
import { OpLog } from '../src/db/oplog.ts';
import { createOp, openEntry, type Op } from '../src/ops.ts';
import * as storage from '../src/storage.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import type { Statement } from '../src/storage.ts';

const LEDGER = path.join(defaultDatabaseDirectory, 'ledger.sqlite3');
// The test double's fault injection (tests/support/expo-sqlite.mjs).
const crash = SQLite as unknown as { faults: { after: number; writes: number }; resetFaults(): void };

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

// What the op log holds: [statement id, narration, amount] per transaction, in order.
async function moves(): Promise<string[]> {
  const log = await new OpLog(storage.withLedger).all();
  return log.flatMap(({ body }) => {
    const op = body as Op;
    if (op.op !== 'create' || op.entry.type !== 'transaction') return [];
    return [`${op.entry.meta?.statement} ${op.entry.narration} ${op.entry.postings[0].units.number}`];
  });
}

const twoRows = (id: string, amount = '-30.10'): Statement => ({ ...statement(id, 'Expenses:Groceries'), rows: [
  { date: '2026-11-03', description: 'Market', amount, account: 'Expenses:Groceries' },
  { date: '2026-11-04', description: 'Refund', amount: '5.00', account: 'Expenses:Groceries' },
] });

const setPending = (scope: string, id: string, pending: number) => storage.withLedger(({ db }) =>
  db.update(statementTable).set({ pending: pending as 0 }).where(and(eq(statementTable.scope, scope), eq(statementTable.id, id))).run());

test('earlier ledgers stay as they were until the user links them, and unselected ones stay reachable', async () => {
  await storage.addStatement('device', statement('a'));
  await storage.addStatement('server-scope', twoRows('b'));
  await setPending('server-scope', 'b', PENDING);
  await storage.addStatement('archive:x:1', statement('z'));
  const engine = new SyncEngine(new OpLog(storage.withLedger));

  const before = await storage.earlierLedgers();
  assert.deepEqual(before.map(({ scope, choice, label }) => [scope, choice, label]),
    [['device', null, 'Kept on this iPhone'], ['server-scope', null, 'An account on the old sync server']]);
  assert.deepEqual((await storage.linkEarlier(engine)), { imported: 0, failed: 0, divergent: 0 }, 'nothing is linked by default');
  assert.deepEqual(await moves(), []);

  await storage.chooseEarlierLedgers(new Map([['device', 'linked'], ['server-scope', 'kept']]));
  assert.deepEqual(await storage.linkEarlier(engine), { imported: 1, failed: 0, divergent: 0 });
  assert.deepEqual(await moves(), ['a Lunch -12.00']);
  assert.equal(await storage.isImported('a'), true);
  assert.equal(await storage.isImported('b'), false);
  // The kept ledger is untouched, upload state included, and still listed.
  const kept = (await storage.earlierLedgers()).find(({ scope }) => scope === 'server-scope')!;
  assert.deepEqual([kept.choice, kept.statements.map(({ id, state, outcome }) => [id, state, outcome])], ['kept', [['b', 'not uploaded', null]]]);
  assert.deepEqual(await storage.statements('server-scope'), [twoRows('b')]);
  assert.deepEqual(await storage.undecidedLedgers(), []);

  // Linked later, from Settings.
  await storage.chooseEarlierLedgers(new Map([['server-scope', 'linked']]));
  assert.deepEqual(await storage.linkEarlier(engine), { imported: 1, failed: 0, divergent: 0 });
  assert.deepEqual(await moves(), ['a Lunch -12.00', 'b Market -30.10', 'b Refund 5.00']);
  assert.deepEqual(await storage.linkEarlier(engine), { imported: 0, failed: 0, divergent: 0 }, 'a second run does nothing');
  await assert.rejects(storage.importStatement(engine, statement('a')), /already in this ledger/);
});

test('first-sign-in choices belong to their account: an interrupted conversion resumes for it alone, and another account finds the ledger bound', async () => {
  await storage.addStatement('device', statement('a'));
  await storage.addStatement('old', twoRows('b'));
  await storage.addStatement('other', statement('c'));
  const bound = () => preferenceProbe.preference(storage.BOUND_USER);

  // Alice links both at her first sign-in; the app is killed before the first conversion finishes.
  await storage.chooseEarlierLedgers(new Map([['device', 'linked'], ['old', 'linked']]), 'alice');
  crash.resetFaults();
  crash.faults.after = 0;
  await storage.linkEarlier(new SyncEngine(new OpLog(storage.withLedger))).catch(() => {});
  crash.resetFaults();
  await storage.closeLedger();
  assert.deepEqual(await moves(), [], 'nothing was converted');

  // Her session is revoked and Bob signs in. The ledger is Alice's (the app asks Bob to
  // sign out or erase it); his choices cannot be recorded against it either.
  assert.equal(await bound(), 'alice');
  await assert.rejects(storage.chooseEarlierLedgers(new Map([['other', 'linked']]), 'bob'), storage.BoundElsewhereError);
  assert.equal((await storage.earlierLedgers()).find(({ scope }) => scope === 'other')!.choice, null);

  // A choice recorded for another account (from before this ledger was bound) is not converted.
  await storage.withLedger(({ db }) => db.run(sql`INSERT INTO legacy_scopes (scope, choice, destination) VALUES ('other', 'linked', 'bob')`));
  // Relaunched: the conversion resumes, for Alice.
  assert.deepEqual(await storage.linkEarlier(new SyncEngine(new OpLog(storage.withLedger))), { imported: 2, failed: 0, divergent: 0 });
  assert.deepEqual(await moves(), ['a Lunch -12.00', 'b Market -30.10', 'b Refund 5.00']);
  assert.equal(await storage.isImported('c'), false);
});

test('linking signed out stays on this iPhone, and binds no account', async () => {
  await storage.addStatement('device', statement('a'));
  await storage.chooseEarlierLedgers(new Map([['device', 'linked']]));
  assert.deepEqual(await storage.linkEarlier(new SyncEngine(new OpLog(storage.withLedger))), { imported: 1, failed: 0, divergent: 0 });
  assert.equal(await preferenceProbe.preference(storage.BOUND_USER), undefined);
});

test('copies of one PDF with different rows wait in review, and the copy picked is imported once', async () => {
  await storage.addStatement('device', twoRows('a'));
  await storage.addStatement('old-1', twoRows('a', '-31.00'));
  await storage.addStatement('old-2', twoRows('a'));
  await storage.addStatement('old-1', statement('c'));
  await setPending('old-1', 'c', CONFLICT);
  await storage.addStatement('old-2', statement('same'));
  await storage.addStatement('device', statement('same'));
  const engine = new SyncEngine(new OpLog(storage.withLedger));
  await storage.chooseEarlierLedgers(new Map([['device', 'linked'], ['old-1', 'linked'], ['old-2', 'linked']]));
  assert.deepEqual(await storage.linkEarlier(engine), { imported: 1, failed: 0, divergent: 4 });
  assert.deepEqual(await moves(), ['same Lunch -12.00'], 'identical copies are imported once; differing ones are not picked silently');

  const review = await storage.divergentCopies();
  assert.deepEqual(review.map(({ id, copies }) => [id, copies.map(({ scope }) => scope)]), [['a', ['device', 'old-1', 'old-2']], ['c', ['old-1']]]);
  await storage.keepCopy(engine, 'a', 'old-1');
  await storage.keepCopy(engine, 'c', null);
  assert.deepEqual(await moves(), ['same Lunch -12.00', 'a Market -31.00', 'a Refund 5.00']);
  assert.deepEqual(await storage.divergentCopies(), []);
  const outcomes = (await storage.earlierLedgers()).flatMap(({ scope, statements }) => statements.map(({ id, outcome }) => `${scope}/${id} ${outcome}`));
  assert.deepEqual(outcomes.sort(), ['device/a dismissed', 'device/same duplicate', 'old-1/a imported', 'old-1/c dismissed', 'old-2/a dismissed', 'old-2/same imported']);

  // A copy that differs from what the ledger already imported: keeping it replaces the entries.
  await storage.addStatement('old-3', twoRows('a', '-29.00'));
  await storage.chooseEarlierLedgers(new Map([['old-3', 'linked']]));
  assert.deepEqual(await storage.linkEarlier(engine), { imported: 0, failed: 0, divergent: 1 });
  assert.deepEqual((await storage.divergentCopies())[0].copies.map(({ scope }) => scope), ['ledger', 'old-3']);
  await storage.keepCopy(engine, 'a', 'old-3');
  const state = await engine.state();
  const reversed = new Set(state.directives().flatMap((directive) => (directive.entry.type === 'reverse' ? [directive.entry.target] : [])));
  const active = state.directives().filter((directive) => directive.status === 'active' && directive.entry.type === 'transaction' && !reversed.has(directive.id))
    .map((directive) => directive.entry.type === 'transaction' && `${directive.entry.meta?.statement} ${directive.entry.postings[0].units.number}`);
  assert.deepEqual(active.sort(), ['a -29.00', 'a 5.00', 'same -12.00']);
  assert.deepEqual((await storage.statements('ledger')).find(({ id }) => id === 'a'), twoRows('a', '-29.00'));
});

test('replacing an imported PDF twice reverses only the entries in effect, never one already reversed', async () => {
  await storage.addStatement('device', twoRows('a'));
  const engine = new SyncEngine(new OpLog(storage.withLedger));
  await storage.chooseEarlierLedgers(new Map([['device', 'linked']]));
  await storage.linkEarlier(engine);
  // The user had already reversed one of the imported entries by hand.
  const refund = (await engine.state()).directives().find((directive) => directive.entry.type === 'transaction' && directive.entry.narration === 'Refund')!;
  await engine.submit(() => [createOp({ type: 'reverse', date: '2026-11-05', target: refund.id })]);

  const effect = async () => {
    const state = await engine.state();
    const reversals = state.directives().flatMap((directive) => (directive.entry.type === 'reverse' ? [directive.entry.target] : []));
    const live = state.directives().filter((directive) => directive.status === 'active' && directive.entry.type === 'transaction' && !state.isReversed(directive.id))
      .map((directive) => directive.entry.type === 'transaction' && `${directive.entry.narration} ${directive.entry.postings[0].units.number}`);
    return { live: live.sort(), reversedTwice: reversals.length - new Set(reversals).size };
  };
  for (const [scope, amount] of [['old-1', '-29.00'], ['old-2', '-28.00']] as const) {
    await storage.addStatement(scope, twoRows('a', amount));
    await storage.chooseEarlierLedgers(new Map([[scope, 'linked']]));
    assert.deepEqual(await storage.linkEarlier(engine), { imported: 0, failed: 0, divergent: 1 });
    await storage.keepCopy(engine, 'a', scope);
    assert.deepEqual(await effect(), { live: [`Market ${amount}`, 'Refund 5.00'], reversedTwice: 0 }, `after keeping ${scope}`);
  }
  assert.deepEqual(await storage.divergentCopies(), []);
});

test('a statement that fails the checks is recorded with the reason and can be tried again', async () => {
  const log = new OpLog(storage.withLedger);
  const engine = new SyncEngine(log);
  // A close made on this iPhone, which the server will refuse.
  const [, close] = await engine.submit(() => [
    createOp(openEntry('Expenses:Dining')), createOp({ type: 'close', date: '2026-01-01', account: 'Expenses:Dining' }),
  ]);
  await storage.addStatement('device', statement('a'));
  await storage.addStatement('device', twoRows('b'));
  await storage.chooseEarlierLedgers(new Map([['device', 'linked']]));
  assert.deepEqual(await storage.linkEarlier(engine), { imported: 1, failed: 1, divergent: 0 });
  const [ledger] = await storage.earlierLedgers();
  assert.deepEqual(ledger.statements.map(({ id, outcome, reason }) => [id, outcome, reason]),
    [['a', 'failed', 'account Expenses:Dining is closed'], ['b', 'imported', null]]);
  assert.deepEqual(await storage.linkEarlier(engine), { imported: 0, failed: 0, divergent: 0 }, 'not retried by itself');
  await log.applyPushed([], [{ op_id: close, code: 'invariant', reason: 'refused' }]);
  await engine.discard([close]);
  assert.deepEqual(await storage.retryEarlier(engine), { imported: 1, failed: 0, divergent: 0 });
  assert.equal(await storage.isImported('a'), true);
});

// Runs `work` with the app killed at every write in turn, relaunches, runs it again to
// completion, and checks the result is the same as a run that was never interrupted.
async function killedAtEveryWrite(setup: () => Promise<void>, work: (engine: SyncEngine) => Promise<unknown>, result: () => Promise<unknown>) {
  await storage.eraseLocalLedger();
  await setup();
  crash.resetFaults();
  await work(new SyncEngine(new OpLog(storage.withLedger)));
  const writes = crash.faults.writes;
  const expected = await result();
  assert.ok(writes > 3);
  for (let after = 0; after <= writes; after += 1) {
    await storage.eraseLocalLedger();
    await setup();
    crash.resetFaults();
    crash.faults.after = after;
    await work(new SyncEngine(new OpLog(storage.withLedger))).catch(() => {});
    crash.resetFaults();
    // Relaunch: a new connection and a new engine, then the same work again.
    await storage.closeLedger();
    await work(new SyncEngine(new OpLog(storage.withLedger))).catch(() => {});
    assert.deepEqual(await result(), expected, `killed at write ${after + 1} of ${writes}`);
  }
}

test('linking an earlier ledger survives being killed at any write, without duplicates', async () => {
  const outcome = async () => ({
    moves: await moves(),
    markers: (await storage.statements('ledger')).map(({ id }) => id).sort(),
    outcomes: (await storage.earlierLedgers()).flatMap(({ scope, statements }) => statements.map(({ id, outcome }) => `${scope}/${id} ${outcome}`)).sort(),
  });
  await killedAtEveryWrite(async () => {
    await storage.addStatement('device', statement('a'));
    await storage.addStatement('device', twoRows('b'));
    await storage.addStatement('old', statement('a'));
    await storage.addStatement('old', twoRows('c', '-1.00'));
    await storage.chooseEarlierLedgers(new Map([['device', 'linked'], ['old', 'linked']]));
  }, (engine) => storage.linkEarlier(engine), outcome);
});

test('importing a PDF survives being killed at any write: its entries are all there once, or not at all', async () => {
  await killedAtEveryWrite(async () => {}, async (engine) => {
    if (!(await storage.isImported('b'))) await storage.importStatement(engine, twoRows('b'));
  }, async () => ({ moves: await moves(), markers: (await storage.statements('ledger')).map(({ id }) => id) }));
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
  assert.equal(inspect<{ n: number }>('SELECT count(*) AS n FROM __drizzle_migrations').n, migrations.journal.entries.length);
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
  await Promise.all(ids.map((id) => storage.addStatement('ledger', statement(id))));
  const [listed, imported] = await Promise.all([storage.statements('ledger'), storage.isImported('c3')]);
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
