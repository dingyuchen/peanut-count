// The account's server data as the app shows it: inbox continuations keep both kinds of
// item. (Account switches are covered against the real edge in account-edge.test.ts.)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountData } from '../src/accountData.ts';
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
