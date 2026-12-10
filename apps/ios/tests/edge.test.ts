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
import type { Fetch } from '../src/net.ts';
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
  ledger.engine.setTransport(new HttpTransport(account, session.deviceId));
  return { account, session, ledger };
}

test('two devices sync one account through the edge Worker', { skip: !server && 'set PEANUT_EDGE_URL to run' }, async () => {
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

  const tablet = await signedIn(email);
  assert.equal(tablet.session.userId, phone.session.userId);
  await tablet.ledger.engine.sync();
  const seen = await transactions((work) => work(tablet.ledger.client));
  assert.deepEqual(seen.map((item) => item.payee).sort(), ['Blue Bottle', 'Tiong Bahru']);
  assert.equal(await tablet.ledger.log.cursor(), await phone.ledger.log.cursor());

  await Promise.all([phone.ledger.close(), tablet.ledger.close()]);
});
