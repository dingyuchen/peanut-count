// End to end against a running edge Worker (`wrangler dev`), skipped unless PEANUT_EDGE_URL
// is set. Two devices sign in to one account with emailed links (read from the directory
// where wrangler dev writes outgoing email), one adds entries offline, both sync, and the
// other sees them. Run from apps/ios:
//   PEANUT_EDGE_URL=http://127.0.0.1:8787 \
//   PEANUT_EDGE_MAIL=../../services/edge/.wrangler/tmp/email npm test -- tests/edge.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import * as SecureStore from 'expo-secure-store';
import { Account } from '../src/auth.ts';
import { transactions } from '../src/db/queries.ts';
import { NetworkError, type Fetch } from '../src/net.ts';
import { amendOp, createOp, mergeOp, posting, transaction, unmergeOp } from '../src/ops.ts';
import type { Transport } from '../src/sync/engine.ts';
import { HttpTransport, Remote } from '../src/remote.ts';
import { device } from './support/ledger.ts';
import { coffee } from './support/ops.ts';

const server = process.env.PEANUT_EDGE_URL;
const mail = process.env.PEANUT_EDGE_MAIL ?? '../../services/edge/.wrangler/tmp/email';

// The newest sign-in link sent after `since` (ms), from wrangler's mail files. They hold
// only the message text, without the recipient, so requests must not overlap.
async function linkFor(since: number): Promise<string> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const files = fs.existsSync(mail) ? fs.readdirSync(mail, { recursive: true, encoding: 'utf8' }) : [];
    const found = files.map((name) => path.join(mail, name))
      .filter((file) => fs.statSync(file).isFile() && fs.statSync(file).mtimeMs >= since)
      .sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs)
      .map((file) => fs.readFileSync(file, 'utf8'))
      .flatMap((text) => text.replace(/=\r?\n/g, '').replace(/=3D/g, '=').match(/https?:\/\/\S+\/v1\/auth\/magic\/verify#token=[\w%.-]+/g) ?? []);
    if (found.length) return found.at(-1)!;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`No sign-in link in ${mail}`);
}

async function signedIn(email: string) {
  (SecureStore as unknown as { reset(): void }).reset();
  const account = new Account(fetch as unknown as Fetch, null);
  const since = Date.now() - 1000;
  await account.requestMagicLink(server!, email);
  const session = await account.completeMagicLink(await linkFor(since));
  const ledger = await device();
  ledger.engine.setTransport(new HttpTransport(account, account.credentials()!));
  return { account, session, ledger };
}

test('two devices sync one account through the edge Worker, offline stretch included', { skip: !server && 'set PEANUT_EDGE_URL to run' }, async () => {
  const email = `e2e-${Date.now()}@example.com`;
  const phone = await signedIn(email);
  const address = await new Remote(phone.account).inboundAddress();
  assert.match(address, /@/);

  await phone.ledger.engine.submit(() => [coffee('2026-11-02', '4.50')]);
  await phone.ledger.engine.submit(() => [coffee('2026-11-03', '5.20', 'Tiong Bahru')]);
  const report = await phone.ledger.engine.sync();
  assert.deepEqual((await phone.ledger.engine.conflicts()).map(({ body, code, reason }) => ({ body, code, reason })), []);
  assert.equal(report.rejected, 0);
  assert.equal((await phone.ledger.log.counts()).pending, 0, 'everything was accepted');

  // A refresh rotates the refresh token. (Before the second sign-in: the Keychain double is
  // shared by the whole process.)
  const before = (await phone.account.load())!;
  await phone.account.accessToken(true);
  assert.notEqual((await phone.account.load())!.refreshToken, before.refreshToken);

  // Airplane mode: every request fails. Entries are saved, and the round ends offline.
  const online = new HttpTransport(phone.account, phone.account.credentials()!);
  const airplane: Transport = {
    deviceId: online.deviceId,
    pull: () => Promise.reject(new NetworkError('offline')),
    push: () => Promise.reject(new NetworkError('offline')),
  };
  phone.ledger.engine.setTransport(airplane);
  const alert = transaction({
    date: '2026-11-04', flag: '!', narration: 'Card alert', meta: { bank_merchant: 'GRAB*FOOD', kind: 'purchase', source: 'email' },
    postings: [posting('Liabilities:Card', '-12.30', 'SGD'), posting('Expenses:Food', '12.30', 'SGD')],
  });
  const [alertId] = (await phone.ledger.engine.submit(() => [createOp(alert)])).slice(-1);
  const [lunchId] = (await phone.ledger.engine.submit(() => [createOp(transaction({
    date: '2026-11-04', payee: 'GrabFood', narration: 'Lunch',
    postings: [posting('Liabilities:Card', '-12.30', 'SGD'), posting('Expenses:Food', '12.30', 'SGD')],
  }))])).slice(-1);
  await phone.ledger.engine.sync().catch(() => {});
  assert.equal(phone.ledger.engine.status.phase, 'offline');
  assert.ok((await phone.ledger.log.counts()).pending >= 2, 'the new accounts and entries wait in the outbox');

  // Back online: the outbox goes through, then the alert merges into the lunch entry.
  phone.ledger.engine.setTransport(online);
  await phone.ledger.engine.sync();
  const [mergeId] = await phone.ledger.engine.submit(() => [mergeOp(lunchId, alertId)]);
  await phone.ledger.engine.sync();
  assert.deepEqual(await phone.ledger.log.counts().then(({ pending, conflict }) => ({ pending, conflict })), { pending: 0, conflict: 0 });

  // The tablet sees the merge, undoes it, and confirms the alert as its own entry.
  const tablet = await signedIn(email);
  assert.equal(tablet.session.userId, phone.session.userId);
  await tablet.ledger.engine.sync();
  const seen = await transactions((work) => work(tablet.ledger.client));
  assert.deepEqual(seen.map((item) => item.payee).sort(), ['Blue Bottle', 'GrabFood', 'Tiong Bahru']);
  assert.equal(await tablet.ledger.log.cursor(), await phone.ledger.log.cursor());
  let state = await tablet.ledger.engine.state();
  const tx = (id: string) => {
    const entry = state.get(id)?.entry;
    return entry?.type === 'transaction' ? entry : undefined;
  };
  assert.equal(state.get(alertId)?.status, 'merged');
  assert.equal(tx(lunchId)?.meta?.bank_merchant, 'GRAB*FOOD');
  await tablet.ledger.engine.submit(() => [unmergeOp(mergeId)]);
  await tablet.ledger.engine.submit(() => [amendOp(alertId, { ...alert, flag: undefined })]);
  await tablet.ledger.engine.sync();
  assert.deepEqual(await tablet.ledger.engine.conflicts(), []);
  state = await tablet.ledger.engine.state();
  assert.deepEqual([state.get(alertId)?.status, tx(alertId)?.flag], ['active', undefined]);
  assert.equal(tx(lunchId)?.meta?.bank_merchant, undefined, 'the unmerge restored the lunch entry');

  await Promise.all([phone.ledger.close(), tablet.ledger.close()]);
});
