// The client against the real edge Worker (built from services/edge, run in Miniflare):
// C4 resolutions are sent once, with the fields the entry's create recorded, and every
// account-scoped call belongs to the sign-in it was made for.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AccountData } from '../src/accountData.ts';
import { Account } from '../src/auth.ts';
import type { LedgerDb } from '../src/db/client.ts';
import { emailResolutions } from '../src/db/schema.ts';
import { blankForm } from '../src/entryForm.ts';
import type { Fetch } from '../src/net.ts';
import { HttpTransport, type UnparsedEmail } from '../src/remote.ts';
import { SheetSaver } from '../src/sheets.ts';
import { startEdgeWorker, type EdgeWorker } from './support/edge-worker.ts';
import { device } from './support/ledger.ts';

const purchase = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)),
  '../../../crates/peanut-core/templates/fixtures/example-bank/purchase.eml'), 'utf8');

let edge: EdgeWorker;
before(async () => { edge = await startEdgeWorker(); });
after(async () => { await edge?.dispose(); });

interface Sent { path: string; method: string; token: string | null; body: unknown }

// An Account whose requests are recorded. `hook` runs after each answer arrives, before
// the caller sees it.
function client() {
  const sent: Sent[] = [];
  const hooks: { after?: (request: Sent) => Promise<void> } = {};
  const recording: Fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers as HeadersInit | undefined);
    const request: Sent = {
      path: url.pathname, method: init?.method ?? 'GET',
      token: headers.get('authorization'), body: typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : null,
    };
    sent.push(request);
    const response = await fetch(input as string, init as RequestInit);
    const hook = hooks.after;
    if (hook) await hook(request);
    return response as never;
  };
  const account = new Account(recording, null);
  const signIn = async (email: string) => {
    await account.requestMagicLink(edge.url, email);
    await account.completeMagicLink(await edge.link());
    return account.credentials()!;
  };
  return { account, sent, hooks, signIn };
}

// A signed-in user with `count` emails waiting for review in the server's inbox.
async function withEmails(signIn: (email: string) => Promise<unknown>, data: () => AccountData, user: string, count: number): Promise<UnparsedEmail[]> {
  await signIn(user);
  const remote = data().remote;
  const to = await remote.inboundAddress();
  await remote.setAllowedSenders(['example-bank.test']);
  for (let index = 0; index < count; index += 1) {
    // "Manual review" makes the Worker hold the email for the user to fill in.
    await edge.deliver(to, purchase.replace('Subject: Example Bank card alert', `Subject: Manual review ${user} ${index}`)
      .replace(/^Message-ID: <([^>]+)>/mi, `Message-ID: <${index}-${user}-$1>`));
  }
  const { emails } = await remote.inbox();
  assert.equal(emails.length, count);
  return emails;
}

const form = (amount: string, payee = 'Fictional Mart') => blankForm({
  amount, payee, category: 'Expenses:Groceries', source: 'Liabilities:Card', date: '2026-12-09', currency: 'SGD',
});

// The ledger's resolution rows, read directly.
const stored = (phone: { client: { db: LedgerDb } }) => phone.client.db.select().from(emailResolutions).all();

const resolves = (sent: Sent[]) => sent.filter((request) => request.path.endsWith('/resolve'));

test('C4: an email is resolved once, after its create is acknowledged, with the create’s fields; edits never resolve again', async () => {
  const { account, sent, signIn } = client();
  const phone = await device();
  let data!: AccountData;
  const open = () => (data ??= new AccountData(account, account.credentials()!, (work) => work(phone.client)));
  try {
    const [email] = await withEmails(signIn, open, 'ana@example.org', 1);
    phone.engine.setTransport(new HttpTransport(account, data.credentials));
    await data.bind();
    const saver = new SheetSaver();
    await saver.save(phone.engine, { kind: 'email', email, initial: blankForm() }, form('1234.50'), '!');
    const draft = () => {
      const found = phone.engine.state().then((state) => state.directives().find((directive) => directive.entry.type === 'transaction')!);
      return found.then((directive) => ({ id: directive.id, entry: directive.entry as never, pending: false, duplicates: [] }));
    };
    // Corrected before the create reached the server: an amend, not a new resolution.
    await saver.save(phone.engine, { kind: 'edit', draft: await draft(), initial: blankForm() }, form('1234.60', 'Fictional Mart Pte'), '!');

    await data.flushResolutions();
    assert.equal(resolves(sent).length, 0, 'nothing is sent before the server has the create');

    await phone.engine.sync();
    await data.flushResolutions();
    await data.flushResolutions();
    const create = (await phone.log.all()).find((op) => (op.body as { op: string; entry?: { type: string } }).entry?.type === 'transaction')!;
    assert.deepEqual(resolves(sent).map((request) => request.body), [{
      op_id: create.opId, date: '2026-12-09', amount: '1234.50', currency: 'SGD', merchant: 'Fictional Mart',
      account: 'Liabilities:Card', category: 'Expenses:Groceries',
    }], 'one resolve, for the create, with the fields it recorded');
    assert.deepEqual(await stored(phone), [], 'resolved for good');
    assert.deepEqual((await data.remote.inbox()).emails, [], 'the server has it as done');

    // A later edit is an ordinary amend.
    await saver.save(phone.engine, { kind: 'edit', draft: await draft(), initial: blankForm() }, form('99.00'), '*');
    await phone.engine.sync();
    await data.flushResolutions();
    assert.equal(resolves(sent).length, 1, 'a completed resolve is never sent again');
  } finally {
    phone.engine.setTransport(null);
    await phone.close();
  }
});

test('an account switch right after the resolutions are read sends none of them, with any token', async () => {
  const { account, sent, hooks, signIn } = client();
  const phone = await device();
  let data!: AccountData;
  const open = () => (data ??= new AccountData(account, account.credentials()!, (work) => work(phone.client)));
  try {
    const emails = await withEmails(signIn, open, 'cara@example.org', 2);
    phone.engine.setTransport(new HttpTransport(account, data.credentials));
    const saver = new SheetSaver();
    for (const email of emails) await saver.save(phone.engine, { kind: 'email', email, initial: blankForm() }, form('1234.50'), '*');
    await phone.engine.sync();
    phone.engine.setTransport(null);
    const cara = data.credentials;

    // Cara signs out and Dan signs in between the read of the queue and the first send.
    let switched = false;
    let armed = false;
    const queue = new AccountData(account, cara, async (work) => {
      const result = await work(phone.client);
      if (armed && !switched) {
        switched = true;
        await account.signOut();
        await signIn('dan@example.org');
      }
      return result;
    });
    await queue.bind();
    armed = true;
    await queue.flushResolutions();
    assert.ok(switched);
    assert.notEqual(account.credentials()?.userId, cara.userId);
    assert.deepEqual(resolves(sent), [], 'nothing went out for Cara’s queue');
    assert.equal((await stored(phone)).filter((row) => row.state === 'waiting').length, 2, 'the queue is kept for Cara');

    // The same between two sends: the first goes, the second does not.
    hooks.after = undefined;
    await account.signOut();
    await signIn('cara@example.org');
    const again = new AccountData(account, account.credentials()!, (work) => work(phone.client));
    await again.bind();
    hooks.after = async (request) => {
      if (!request.path.endsWith('/resolve')) return;
      hooks.after = undefined;
      await account.signOut();
      await signIn('dan@example.org');
    };
    await again.flushResolutions();
    assert.equal(resolves(sent).length, 1, 'the second resolution waits for Cara');
    // The first answer arrived after the switch, so it is dropped and that row stays too:
    // sending it again later is harmless, as the edge answers 204 to a completed resolve.
    assert.equal((await stored(phone)).length, 2);
  } finally {
    phone.engine.setTransport(null);
    await phone.close();
  }
});

test('the account data of a replaced sign-in publishes nothing more, and the next one starts empty', async () => {
  const { account, hooks, signIn } = client();
  const phone = await device();
  let data!: AccountData;
  const open = () => (data ??= new AccountData(account, account.credentials()!, (work) => work(phone.client)));
  try {
    await withEmails(signIn, open, 'eve@example.org', 1);
    const views: unknown[] = [];
    data.subscribe((view) => views.push(view));
    // Eve signs out and Finn signs in while her inbox is on its way.
    hooks.after = async (request) => {
      if (request.path !== '/v1/inbox') return;
      hooks.after = undefined;
      data.close();
      await account.signOut();
      await signIn('finn@example.org');
    };
    await data.load();
    assert.deepEqual(views, [], 'Eve’s answers are not shown');
    const finn = new AccountData(account, account.credentials()!, (work) => work(phone.client));
    assert.deepEqual(finn.view.emails, []);
    await finn.load();
    assert.deepEqual(finn.view.emails, [], 'Finn sees his own inbox only');
  } finally {
    await phone.close();
  }
});
