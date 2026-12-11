// The account's server data as the app shows it: inbox continuations keep both kinds of
// item, and the ledger's resolutions stay hidden and untouched until the ledger is
// confirmed to be this account's. (Account switches are covered against the real edge in
// account-edge.test.ts.)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountData } from '../src/accountData.ts';
import { emailResolutions } from '../src/db/schema.ts';
import { blankForm } from '../src/entryForm.ts';
import { HttpError } from '../src/net.ts';
import type { UnparsedEmail } from '../src/remote.ts';
import { Resolutions } from '../src/resolutions.ts';
import { SheetSaver } from '../src/sheets.ts';
import { FakeServer } from './support/fake-server.ts';
import { device } from './support/ledger.ts';

test('a Gmail confirmation on page 21 of the inbox shows once the next pages are loaded', async () => {
  const phone = await device();
  try {
    const page = (index: number) => ({
      emails: [{ fingerprint: `e${index}`, received_at: '2026-12-01T08:00:00Z', sender: 'a@bank.example', subject: null, snippet: '', status: 'needs_review' }],
      gmail_confirmations: index === 21 ? [{ fingerprint: 'gmail', received_at: '2026-12-01T08:00:00Z', code: '123456' }] : [],
      next_cursor: index < 21 ? `p${index + 1}` : null,
    });
    const account = {
      callAs: async <T>(_: number, path: string): Promise<T> => {
        if (path.startsWith('/v1/inbox')) return page(Number(/cursor=p(\d+)/.exec(path)?.[1] ?? 1)) as T;
        if (path.startsWith('/v1/activity')) return { items: [], next_cursor: null } as T;
        if (path === '/v1/me') return { inbound_address: 'tx@ingest.example.com' } as T;
        return { auto_merge: false, allowed_senders: [], account_hints: [], category_rules: [] } as T;
      },
    };
    const data = new AccountData(account as never, { generation: 1, server: 'https://x', userId: 'u', deviceId: 'd' }, (work) => work(phone.client));
    await data.load();
    assert.equal(data.view.emails.length, 20);
    assert.deepEqual(data.view.confirmations, []);
    assert.ok(data.view.inboxMore, 'Settings can ask for the next page');
    await data.moreInbox();
    assert.deepEqual(data.view.confirmations.map(({ code }) => code), ['123456']);
    assert.equal(data.view.emails.length, 21);
    assert.equal(data.view.inboxMore, null);
  } finally { await phone.close(); }
});

test('before the ledger is confirmed as its own, an account sees, sends, retries and dismisses none of its resolutions', async () => {
  const phone = await device();
  try {
    // The previous account's ledger: one resolution refused for good, one still waiting.
    const server = new FakeServer();
    phone.engine.setTransport(server.transport('phone'));
    const email = (fingerprint: string): UnparsedEmail => ({
      fingerprint, sender: 'alerts@bank.example', subject: 'Card alert', received_at: '2026-12-01T08:00:00Z', snippet: '…', status: 'needs_review',
    });
    const saver = new SheetSaver();
    for (const fingerprint of ['gone', 'later']) {
      await saver.save(phone.engine, { kind: 'email', email: email(fingerprint), initial: blankForm() },
        blankForm({ amount: '4.50', payee: 'Hawker', category: 'Expenses:Food', date: '2026-12-01' }), '*');
    }
    await phone.engine.sync();
    phone.engine.setTransport(null);
    await new Resolutions((work) => work(phone.client), {
      resolveEmail: async (fingerprint) => { throw fingerprint === 'gone' ? new HttpError(404, 'not_found', 'No such email.') : new HttpError(503, 'unavailable', 'Later.'); },
    }).flush();
    const rows = async () => Object.fromEntries((await phone.client.db.select().from(emailResolutions).all()).map((row) => [row.fingerprint, row.state]));
    assert.deepEqual(await rows(), { gone: 'failed', later: 'waiting' });

    // Another account signs in; the app has not confirmed the ledger is its own.
    const calls: string[] = [];
    const account = {
      callAs: async <T>(_: number, path: string): Promise<T> => {
        calls.push(path);
        if (path.startsWith('/v1/inbox?')) return { emails: [email('gone'), email('later')], gmail_confirmations: [], next_cursor: null } as T;
        if (path.startsWith('/v1/activity')) return { items: [], next_cursor: null } as T;
        if (path === '/v1/me') return { inbound_address: 'tx@ingest.example.com' } as T;
        if (path.startsWith('/v1/settings')) return { auto_merge: false, allowed_senders: [], account_hints: [], category_rules: [] } as T;
        return undefined as T;
      },
    };
    const data = new AccountData(account as never, { generation: 2, server: 'https://x', userId: 'bob', deviceId: 'd' }, (work) => work(phone.client));
    await data.load();
    assert.deepEqual(data.view.failedResolutions, [], 'the other account’s refusals are not shown');
    assert.deepEqual(data.view.emails.map(({ fingerprint }) => fingerprint), ['gone', 'later'], 'and its queue hides nothing');
    await data.retryResolution('gone');
    await data.dismissResolution('gone');
    await data.flushResolutions();
    await data.loadResolutions();
    assert.deepEqual(data.view.failedResolutions, []);
    assert.deepEqual(await rows(), { gone: 'failed', later: 'waiting' }, 'nothing was changed');
    assert.ok(!calls.some((path) => path.endsWith('/resolve')), 'nothing was sent');

    // Once it is (sync started for it), they are its own.
    await data.bind();
    assert.deepEqual(data.view.failedResolutions.map(({ fingerprint }) => fingerprint), ['gone']);
    await data.dismissResolution('gone');
    assert.deepEqual(await rows(), { later: 'waiting' });
  } finally {
    phone.engine.setTransport(null);
    await phone.close();
  }
});
