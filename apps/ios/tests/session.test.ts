// A sync round belongs to one account and one ledger. When the account signs out, another
// signs in, or the ledger is erased while a request is in flight, the round stops: it
// sends nothing more, with nobody's token, and stores nothing it receives.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import * as SecureStore from 'expo-secure-store';
import { Account } from '../src/auth.ts';
import { OpLog } from '../src/db/oplog.ts';
import { StaleSessionError, type Fetch } from '../src/net.ts';
import { HttpTransport } from '../src/remote.ts';
import * as storage from '../src/storage.ts';
import { SyncEngine } from '../src/sync/engine.ts';
import { FakeServer } from './support/fake-server.ts';
import { device } from './support/ledger.ts';
import { coffee } from './support/ops.ts';

const SERVER = 'https://ledger.example.com';

beforeEach(() => (SecureStore as unknown as { reset(): void }).reset());

// The fake server's fetch, with every request's bearer token recorded and the next pull
// held until released.
function gated(server: FakeServer) {
  const sent: { method: string; path: string; token: string | undefined }[] = [];
  let release: () => void = () => {};
  let arrived: () => void = () => {};
  let hold = false;
  const held = new Promise<void>((resolve) => { arrived = resolve; });
  const fetch: Fetch = async (url, init) => {
    const { pathname } = new URL(url);
    if (hold && pathname === '/v1/sync' && init.method === 'GET') {
      hold = false;
      // The server answers now; the answer reaches the app only when released.
      const response = await server.fetch(url, init);
      arrived();
      // Like a real fetch, an aborted request rejects at once.
      await new Promise<void>((resolve, reject) => {
        release = resolve;
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
      return response;
    }
    sent.push({ method: init.method, path: pathname, token: /^Bearer (.+)$/.exec(init.headers.Authorization ?? '')?.[1] });
    return server.fetch(url, init);
  };
  return { fetch, sent, held, holdNextPull: () => { hold = true; }, release: () => release() };
}

async function signIn(server: FakeServer, account: Account, email: string) {
  await account.requestMagicLink(SERVER, email);
  return account.completeMagicLink(server.sent.at(-1)!.link);
}

for (const how of ['signs out', 'is replaced by another sign-in'] as const) {
  test(`a pull in flight when the account ${how} sends and stores nothing afterwards`, async () => {
    const server = new FakeServer();
    const net = gated(server);
    const account = new Account(net.fetch, null, () => server.now);
    await signIn(server, account, 'ana@example.com');
    const phone = await device();
    try {
      phone.engine.setTransport(new HttpTransport(account, account.credentials()!));
      await phone.engine.submit(() => [coffee()]);
      server.ingestEmail({ date: '2026-11-02', merchant: 'Other', amount: '9.00' });
      net.holdNextPull();
      const round = phone.engine.sync();
      await net.held;
      if (how === 'signs out') await account.signOut();
      const bob = await signIn(server, account, 'bob@example.com');
      net.release();
      await assert.rejects(round, StaleSessionError);

      assert.deepEqual(net.sent.filter(({ method, path }) => method === 'POST' && path === '/v1/sync'), [], 'Ana’s outbox never went to Bob');
      assert.ok(!net.sent.some(({ token }) => token === bob.accessToken), 'no request carried Bob’s token');
      assert.equal(await phone.log.cursor(), 0, 'the late pull was not stored');
      assert.ok((await phone.log.all()).every((op) => op.state === 'pending'));
      assert.equal(server.log.length, 3, 'only the server’s opens and the email');
      assert.notEqual(phone.engine.status.phase, 'syncing');
    } finally {
      phone.engine.setTransport(null);
      await phone.close();
    }
  });
}

test('detach cancels the request in flight and waits for the round to stop', async () => {
  const server = new FakeServer();
  const net = gated(server);
  const account = new Account(net.fetch, null, () => server.now);
  await signIn(server, account, 'ana@example.com');
  const phone = await device();
  try {
    phone.engine.setTransport(new HttpTransport(account, account.credentials()!));
    await phone.engine.submit(() => [coffee()]);
    net.holdNextPull();
    const round = phone.engine.sync();
    await net.held;
    // The answer is never released: detach must not wait for it.
    await phone.engine.detach();
    await assert.rejects(round, StaleSessionError);
    assert.equal(phone.engine.status.phase, 'idle');
    assert.equal(await phone.log.cursor(), 0);
  } finally {
    net.release();
    await phone.close();
  }
});

test('an answer that arrives after the ledger was erased is not written to the new ledger', async () => {
  await storage.eraseLocalLedger();
  const server = new FakeServer();
  const net = gated(server);
  const account = new Account(net.fetch, null, () => server.now);
  await signIn(server, account, 'ana@example.com');
  const engine = new SyncEngine(new OpLog(storage.ledgerRunner()), { debounceMs: 60_000 });
  engine.setTransport(new HttpTransport(account, account.credentials()!));
  await engine.submit(() => [coffee()]);
  net.holdNextPull();
  const round = engine.sync();
  await net.held;
  // The user confirmed the erase; the new ledger is opened at once.
  await storage.eraseLocalLedger();
  const fresh = new OpLog(storage.withLedger);
  assert.equal(await fresh.cursor(), 0);
  net.release();
  await assert.rejects(round, StaleSessionError);
  assert.equal(await fresh.cursor(), 0, 'the late pull is not in the new ledger');
  assert.deepEqual(await fresh.all(), []);
  assert.deepEqual(net.sent.filter(({ method, path }) => method === 'POST' && path === '/v1/sync'), []);
  await assert.rejects(engine.submit(() => [coffee()]), storage.StaleLedgerError, 'the old engine cannot write to the new ledger');
  engine.setTransport(null);
});
