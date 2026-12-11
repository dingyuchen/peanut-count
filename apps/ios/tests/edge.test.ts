// End to end against a running edge Worker (`wrangler dev`), skipped unless PEANUT_EDGE_URL
// is set. Two devices sign in to one account with emailed links (read from the directory
// where wrangler dev writes outgoing email), one adds entries offline, both sync, and the
// other sees them. The edge's own matcher (M5) merges a card alert into the matching draft
// automatically; the other device undoes that from Activity, pushing the served undo as
// is, then merges the pair itself. Run from apps/ios:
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
import { createOp, mergeOp, posting, transaction } from '../src/ops.ts';
import { activityCards } from '../src/present.ts';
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

async function signedIn(email: string, http: Fetch = fetch as unknown as Fetch) {
  (SecureStore as unknown as { reset(): void }).reset();
  const account = new Account(http, null);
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
  // A card alert (as an email-sourced draft) and the lunch it belongs to, saved for review.
  const alert = transaction({
    date: '2026-11-04', flag: '!', payee: 'SQ *HAWKER CENTRE', narration: 'Card alert',
    meta: { bank_merchant: 'SQ *HAWKER CENTRE', kind: 'purchase', source: 'email' },
    postings: [posting('Liabilities:Card', '-12.30', 'SGD'), posting('Expenses:Food', '12.30', 'SGD')],
  });
  const [alertId] = (await phone.ledger.engine.submit(() => [createOp(alert)])).slice(-1);
  const [lunchId] = (await phone.ledger.engine.submit(() => [createOp(transaction({
    date: '2026-11-04', flag: '!', payee: 'Hawker Centre', narration: 'Lunch',
    postings: [posting('Liabilities:Card', '-12.30', 'SGD'), posting('Expenses:Food', '12.30', 'SGD')],
  }))])).slice(-1);
  await phone.ledger.engine.sync().catch(() => {});
  assert.equal(phone.ledger.engine.status.phase, 'offline');
  assert.ok((await phone.ledger.log.counts()).pending >= 2, 'the new accounts and entries wait in the outbox');

  // Back online: the outbox goes through, and the edge's matcher merges the alert into the
  // lunch on its own. The merge leaves the lunch a draft for the user to review.
  phone.ledger.engine.setTransport(online);
  await phone.ledger.engine.sync();
  assert.deepEqual(await phone.ledger.log.counts().then(({ pending, conflict }) => ({ pending, conflict })), { pending: 0, conflict: 0 });
  let state = await phone.ledger.engine.state();
  const tx = (id: string) => {
    const entry = state.get(id)?.entry;
    return entry?.type === 'transaction' ? entry : undefined;
  };
  const [auto] = state.merges();
  assert.deepEqual(auto && { keep: auto.keep, absorb: auto.absorb, auto: auto.auto, undone: auto.undone },
    { keep: lunchId, absorb: alertId, auto: true, undone: false });
  assert.equal(state.get(alertId)?.status, 'merged');
  assert.deepEqual([tx(lunchId)?.flag, tx(lunchId)?.meta?.auto_merged, tx(lunchId)?.meta?.bank_merchant], ['!', 'true', 'SQ *HAWKER CENTRE']);

  // The tablet sees the merge in Activity and undoes it. The push carries the served undo
  // body byte for byte.
  const sent: string[] = [];
  const recording: Fetch = (url, init) => {
    if (init?.method === 'POST' && String(url).endsWith('/v1/sync') && typeof init.body === 'string') sent.push(init.body);
    return (fetch as unknown as Fetch)(url, init);
  };
  const tablet = await signedIn(email, recording);
  assert.equal(tablet.session.userId, phone.session.userId);
  await tablet.ledger.engine.sync();
  const seen = await transactions((work) => work(tablet.ledger.client));
  assert.deepEqual(seen.map((item) => item.payee).sort(), ['Blue Bottle', 'Hawker Centre', 'Tiong Bahru']);
  assert.equal(await tablet.ledger.log.cursor(), await phone.ledger.log.cursor());
  // Activity joins the server's item with the replica's merge (the item's id is the merge
  // op id): one card, whose Undo is the served body itself.
  const cards = async () => {
    const replica = await tablet.ledger.engine.state();
    const merges = replica.merges().map((record) => ({ record, undoable: replica.undoable(record) }));
    return activityCards(merges, (await new Remote(tablet.account).activity()).items).filter((card) => card.key === auto.opId);
  };
  const item = (await new Remote(tablet.account).activity()).items.find((entry) => entry.kind === 'auto_merge');
  assert.equal(item?.id, auto.opId);
  assert.deepEqual(item?.undo, { op: 'unmerge', merge_op: auto.opId });
  const [card] = await cards();
  assert.equal((await cards()).length, 1, 'one card for the merge');
  assert.deepEqual(card.undo, item!.undo);
  const [undoId] = await tablet.ledger.engine.submit(() => [card.undo!]);
  await tablet.ledger.engine.sync();
  assert.deepEqual(await tablet.ledger.engine.conflicts(), []);
  const pushed = sent.map((text) => JSON.parse(text) as { ops: { op_id: string; body: unknown }[] })
    .flatMap((request) => request.ops).find((op) => op.op_id === undoId);
  assert.equal(JSON.stringify(pushed?.body), JSON.stringify(item!.undo));
  state = await tablet.ledger.engine.state();
  assert.equal(state.get(alertId)?.status, 'active');
  assert.deepEqual([tx(lunchId)?.flag, tx(lunchId)?.meta], ['!', undefined], 'the undo restored the lunch draft');
  assert.equal((await new Remote(tablet.account).activity()).items.find((entry) => entry.id === item!.id)?.undo, undefined,
    'an undone merge offers no Undo');
  assert.deepEqual((await cards()).map((entry) => entry.undo), [null], 'still one card, and no second Undo');

  // The user merges the pair: a user's merge confirms the lunch. The phone agrees.
  await tablet.ledger.engine.submit(() => [mergeOp(lunchId, alertId)]);
  await tablet.ledger.engine.sync();
  assert.deepEqual(await tablet.ledger.engine.conflicts(), []);
  await phone.ledger.engine.sync();
  state = await phone.ledger.engine.state();
  assert.deepEqual([state.get(alertId)?.status, tx(lunchId)?.flag, tx(lunchId)?.meta?.auto_merged],
    ['merged', undefined, undefined]);
  assert.equal(await phone.ledger.log.cursor(), await tablet.ledger.log.cursor());

  await Promise.all([phone.ledger.close(), tablet.ledger.close()]);
});
