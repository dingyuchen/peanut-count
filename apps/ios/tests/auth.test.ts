import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { beforeEach, test } from 'node:test';
import * as SecureStore from 'expo-secure-store';
import { Account, SignedOutError, isMagicLink, linkToken, pkcePair, type Passkeys } from '../src/auth.ts';
import { StaleSessionError, serverUrl, type Fetch } from '../src/net.ts';
import { HttpTransport, Remote } from '../src/remote.ts';
import { FakeServer } from './support/fake-server.ts';
import { device } from './support/ledger.ts';
import { coffee } from './support/ops.ts';

const SERVER = 'https://ledger.example.com';

beforeEach(() => (SecureStore as unknown as { reset(): void }).reset());

async function signIn(server: FakeServer, account: Account) {
  await account.requestMagicLink(SERVER, 'Ana@Example.com ');
  return account.completeMagicLink(server.sent.at(-1)!.link);
}

test('the magic-link verifier is 43 URL-safe characters and the challenge is its unpadded SHA-256', async () => {
  const { verifier, challenge } = await pkcePair();
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(challenge, createHash('sha256').update(verifier).digest('base64url'));
  assert.equal(linkToken('https://ledger.example.com/v1/auth/magic/verify#token=abc%2Fd'), 'abc/d');
  assert.equal(isMagicLink('https://ledger.example.com/v1/auth/magic/verify#token=x'), true);
  assert.equal(isMagicLink('peanutcount://expo-sharing'), false);
});

test('a magic link signs in only with the verifier kept on this device, and only once', async () => {
  const server = new FakeServer();
  const account = new Account(server.fetch, null, () => server.now);
  await account.requestMagicLink(SERVER, 'Ana@Example.com ');
  const request = server.requests.at(-1)!;
  assert.deepEqual(Object.keys(request.body as object).sort(), ['code_challenge', 'email']);
  assert.deepEqual(await account.pendingLink(), { server: SERVER, email: 'ana@example.com' });

  // The app is killed during the round trip through Mail: the verifier survives in the Keychain.
  const restarted = new Account(server.fetch, null, () => server.now);
  const session = await restarted.completeMagicLink(server.sent.at(-1)!.link);
  assert.equal(session.userId, 'user-Ana@Example.com');
  assert.equal(session.deviceId, await restarted.deviceId());
  assert.equal(session.email, 'Ana@Example.com');
  const verify = server.requests.at(-1)!.body as Record<string, string>;
  assert.equal(createHash('sha256').update(verify.verifier).digest('base64url'), (request.body as Record<string, string>).code_challenge);
  assert.deepEqual(JSON.parse((await SecureStore.getItemAsync('peanut.session'))!), session);
  assert.equal(await restarted.pendingLink(), null, 'the verifier is used up');
  await assert.rejects(restarted.completeMagicLink(server.sent.at(-1)!.link), /Request a new sign-in link/);
});

test('a link requested elsewhere is refused', async () => {
  const server = new FakeServer();
  const phone = new Account(server.fetch, null, () => server.now);
  await phone.requestMagicLink(SERVER, 'ana@example.com');
  const own = server.sent.at(-1)!.link;
  // Someone else requests a link for the same address and forwards it.
  const other = new Account(server.fetch, null, () => server.now);
  await other.requestMagicLink(SERVER, 'ana@example.com');
  await phone.requestMagicLink(SERVER, 'ana@example.com');
  await assert.rejects(phone.completeMagicLink(own), /expired or was already used/);
});

test('access tokens refresh before expiry, concurrent calls share one refresh, and the new refresh token is stored', async () => {
  const server = new FakeServer();
  const account = new Account(server.fetch, null, () => server.now);
  const first = await signIn(server, account);
  server.now += 14.5 * 60 * 1000;
  const refreshes = () => server.requests.filter((request) => request.path === '/v1/auth/refresh').length;
  await Promise.all([account.call('/v1/me'), account.call('/v1/me'), account.call('/v1/me')]);
  assert.equal(refreshes(), 1);
  assert.notEqual(account.session!.refreshToken, first.refreshToken);
  const stored = JSON.parse((await SecureStore.getItemAsync('peanut.session'))!) as { refreshToken: string };
  assert.equal(stored.refreshToken, account.session!.refreshToken);

  // A token the server stopped accepting early gets one forced refresh.
  server.expireAccessTokens();
  server.now += 1000;
  assert.deepEqual(await account.call('/v1/me'), { user_id: 'user-Ana@Example.com', inbound_address: 'tx+abc@ingest.example.com' });
  assert.equal(refreshes(), 2);
});

test('a 401 on refresh means signing in again; the session is forgotten', async () => {
  const server = new FakeServer();
  const account = new Account(server.fetch, null, () => server.now);
  await signIn(server, account);
  const seen: (string | null)[] = [];
  account.subscribe((session) => seen.push(session?.userId ?? null));
  server.revokeAll();
  await assert.rejects(account.call('/v1/me'), SignedOutError);
  assert.equal(account.session, null);
  assert.equal(await SecureStore.getItemAsync('peanut.session'), null);
  assert.deepEqual(seen, [null]);
});

// The fake server's fetch with the next refresh held until released: the server has
// answered (or will refuse) and the answer is on its way.
function heldRefresh(server: FakeServer) {
  let release: (refuse: boolean) => void = () => {};
  let arrived: () => void = () => {};
  let hold = false;
  const held = new Promise<void>((resolve) => { arrived = resolve; });
  const fetch: Fetch = async (url, init) => {
    if (hold && new URL(url).pathname === '/v1/auth/refresh') {
      hold = false;
      arrived();
      const refuse = await new Promise<boolean>((resolve) => { release = resolve; });
      if (refuse) server.revokeAll('user-Ana@Example.com');
      return server.fetch(url, init);
    }
    return server.fetch(url, init);
  };
  return { fetch, held, hold: () => { hold = true; }, release: (refuse = false) => release(refuse) };
}

const storedSession = async () => {
  const stored = await SecureStore.getItemAsync('peanut.session');
  return stored ? (JSON.parse(stored) as { userId: string }).userId : null;
};

for (const next of ['sign-out', 'another sign-in'] as const) {
  test(`a refresh whose Keychain write is still running at ${next} does not bring the old session back`, async () => {
    const server = new FakeServer();
    const account = new Account(server.fetch, null, () => server.now);
    await signIn(server, account);
    const ana = account.session!;
    const seen: (string | null)[] = [];
    account.subscribe((session) => seen.push(session?.userId ?? null));
    server.now += 14.5 * 60 * 1000;
    const write = (SecureStore as unknown as { holdNextWrite(key: string): { arrived: Promise<void>; release(): void } })
      .holdNextWrite('peanut.session');
    const call = account.call('/v1/me');
    await write.arrived;
    let switched: Promise<unknown>;
    if (next === 'sign-out') {
      switched = account.signOut();
    } else {
      await account.requestMagicLink(SERVER, 'bob@example.com');
      switched = account.completeMagicLink(server.sent.at(-1)!.link);
      // The new session is in place at once; its Keychain write waits behind Ana's.
      await new Promise((resolve) => setImmediate(resolve));
    }
    write.release();
    await switched;
    await assert.rejects(call, StaleSessionError);
    const expected = next === 'sign-out' ? null : 'user-bob@example.com';
    assert.equal(account.session?.userId ?? null, expected);
    assert.notEqual(account.session?.refreshToken, ana.refreshToken);
    assert.equal(await storedSession(), expected);
    assert.deepEqual(seen, [expected]);
  });
}

for (const outcome of ['succeeds', 'is refused'] as const) {
  test(`a refresh that ${outcome} after sign-out does not bring the session back`, async () => {
    const server = new FakeServer();
    const net = heldRefresh(server);
    const account = new Account(net.fetch, null, () => server.now);
    await signIn(server, account);
    const seen: (string | null)[] = [];
    account.subscribe((session) => seen.push(session?.userId ?? null));
    server.now += 14.5 * 60 * 1000;
    net.hold();
    const call = account.call('/v1/me');
    await net.held;
    await account.signOut();
    net.release(outcome === 'is refused');
    await assert.rejects(call, StaleSessionError);
    assert.equal(account.session, null);
    assert.equal(await storedSession(), null);
    assert.deepEqual(seen, [null]);
  });

  test(`a refresh that ${outcome} after another sign-in leaves the new session alone`, async () => {
    const server = new FakeServer();
    const net = heldRefresh(server);
    const account = new Account(net.fetch, null, () => server.now);
    await signIn(server, account);
    server.now += 14.5 * 60 * 1000;
    net.hold();
    const call = account.call('/v1/me');
    await net.held;
    await account.requestMagicLink(SERVER, 'bob@example.com');
    const bob = await account.completeMagicLink(server.sent.at(-1)!.link);
    // Bob's calls do not wait for Ana's refresh.
    assert.deepEqual(await account.call('/v1/me'), { user_id: 'user-bob@example.com', inbound_address: 'tx+abc@ingest.example.com' });
    net.release(outcome === 'is refused');
    await assert.rejects(call, StaleSessionError);
    assert.equal(account.session?.userId, 'user-bob@example.com');
    assert.equal(account.session?.refreshToken, bob.refreshToken);
    assert.equal(await storedSession(), 'user-bob@example.com');
  });
}

test('sync runs over HTTP with the session\'s device id', async () => {
  const server = new FakeServer();
  const account = new Account(server.fetch, null, () => server.now);
  const session = await signIn(server, account);
  const phone = await device();
  try {
    phone.engine.setTransport(new HttpTransport(account, account.credentials()!));
    await phone.engine.sync();
    assert.equal(await phone.log.cursor(), 2);
    assert.equal(server.requests.filter((request) => request.path === '/v1/sync').length, 1, 'nothing to push');
    assert.equal(await new Remote(account).inboundAddress(), 'tx+abc@ingest.example.com');
    // A transport with another device id is refused by the server and ends the session.
    phone.engine.setTransport(new HttpTransport(account, { ...account.credentials()!, deviceId: 'someone-else' }));
    await phone.engine.submit(() => [coffee()]);
    await assert.rejects(phone.engine.sync(), SignedOutError);
  } finally {
    phone.engine.setTransport(null);
    await phone.close();
  }
});

test('passkey sign-up passes the server options to the authenticator and its credential back', async () => {
  const calls: string[] = [];
  const passkeys: Passkeys = {
    register: async (options) => { calls.push(options); return JSON.stringify({ id: 'cred', type: 'public-key' }); },
    authenticate: async () => { throw new Error('unused'); },
  };
  const requests: { path: string; body: unknown }[] = [];
  const account = new Account(async (url, init) => {
    const path = new URL(url).pathname;
    requests.push({ path, body: JSON.parse(init.body!) });
    const value = path.endsWith('/options') ? { challenge_id: 'c1', options: { challenge: 'abc', rp: { id: 'ledger.example.com' } } }
      : { access_token: 'a', refresh_token: 'r', expires_in: 900, device_id: 'd', user_id: 'u' };
    return { status: 200, ok: true, json: async () => value };
  }, passkeys);
  const session = await account.passkeySignUp(SERVER);
  assert.equal(session.userId, 'u');
  assert.deepEqual(JSON.parse(calls[0]), { challenge: 'abc', rp: { id: 'ledger.example.com' } });
  assert.deepEqual(requests.map((request) => request.path), ['/v1/auth/passkey/register/options', '/v1/auth/passkey/register/verify']);
  assert.deepEqual(requests[1].body, { challenge_id: 'c1', response: { id: 'cred', type: 'public-key' } });
  await assert.rejects(new Account(async () => { throw new Error('unused'); }, null).passkeySignIn(SERVER), /Passkeys are not available/);
});

test('server addresses must be HTTPS, except for a local wrangler dev server', () => {
  assert.equal(serverUrl(' https://ledger.example.com/ '), 'https://ledger.example.com');
  assert.equal(serverUrl('http://localhost:8787'), 'http://localhost:8787');
  assert.throws(() => serverUrl('http://ledger.example.com'), /HTTPS/);
  assert.throws(() => serverUrl('https://user:pw@ledger.example.com'), /HTTPS/);
});
