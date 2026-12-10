// The C4 inbox, settings and activity client against a scripted server.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Remote, RepeatedCursorError, type Caller } from '../src/remote.ts';

type Call = { path: string; method: string; body?: unknown };

function server(answer: (call: Call) => unknown): Caller & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async call<T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<T> {
      const call = { path, method: options.method ?? 'GET', body: options.body };
      calls.push(call);
      return answer(call) as T;
    },
  };
}

const email = (fingerprint: string) => ({
  fingerprint, sender: 'alerts@bank.example', subject: 'Card alert', received_at: '2026-12-01T08:00:00Z', snippet: '…', status: 'needs_review',
});

test('the inbox and activity follow next_cursor until the last page', async () => {
  const fake = server(({ path }) => {
    if (path === '/v1/inbox?limit=200') return { emails: [email('a')], gmail_confirmations: [], next_cursor: 'p 2' };
    if (path === '/v1/inbox?limit=200&cursor=p%202') {
      return { emails: [email('b')], gmail_confirmations: [{ fingerprint: 'g', received_at: '2026-12-01T09:00:00Z', code: '123' }], next_cursor: null };
    }
    if (path === '/v1/activity') return { items: [{ id: '1', kind: 'auto_merge', summary: 'x', created_at: '2026-12-01T10:00:00Z' }], next_cursor: 'c' };
    if (path === '/v1/activity?cursor=c') return { items: [], next_cursor: null };
    throw new Error(`unexpected ${path}`);
  });
  const remote = new Remote(fake);
  const inbox = await remote.inbox();
  assert.deepEqual(inbox.emails.map((item) => item.fingerprint), ['a', 'b']);
  assert.deepEqual(inbox.gmail_confirmations.map((item) => item.fingerprint), ['g']);
  assert.equal(inbox.next_cursor, null);
  assert.deepEqual((await remote.activity()).items.map((item) => item.id), ['1']);
});

test('a long inbox stops after 20 pages with a cursor to load the rest, and a repeated cursor is an error', async () => {
  // 25 pages, one email each.
  const pages = server(({ path }) => {
    const page = Number(/cursor=p(\d+)/.exec(path)?.[1] ?? 0);
    return { emails: [email(`e${page}`)], gmail_confirmations: [], next_cursor: page < 24 ? `p${page + 1}` : null };
  });
  const remote = new Remote(pages);
  const first = await remote.inbox();
  assert.equal(first.emails.length, 20);
  assert.equal(first.next_cursor, 'p20', 'the 20th page still had a next_cursor');
  const rest = await remote.inbox(first.next_cursor);
  assert.deepEqual(rest.emails.map((item) => item.fingerprint), ['e20', 'e21', 'e22', 'e23', 'e24']);
  assert.equal(rest.next_cursor, null);

  const looping = server(({ path }) => (path.endsWith('cursor=b')
    ? { items: [{ id: 'b', kind: 'auto_merge', summary: 'b', created_at: '2026-12-01T10:00:00Z' }], next_cursor: 'a' }
    : { items: [{ id: 'a', kind: 'auto_merge', summary: 'a', created_at: '2026-12-01T10:00:00Z' }], next_cursor: path.endsWith('cursor=a') ? 'b' : 'a' }));
  await assert.rejects(new Remote(looping).activity(), RepeatedCursorError);
  assert.equal(looping.calls.length, 3, 'stops at the first cursor it has seen before');
  const self = server(() => ({ items: [], next_cursor: 'same' }));
  await assert.rejects(new Remote(self).activity('same'), RepeatedCursorError, 'a page that points back at itself');
});

test('settings lists are replaced whole and the stored list is returned', async () => {
  const fake = server(({ path, body }) => {
    if (path === '/v1/settings/allowed_senders') return { allowed_senders: (body as { allowed_senders: string[] }).allowed_senders.map((d) => d.toLowerCase()) };
    if (path === '/v1/inbox/f%2F1/reparse') return { status: 'resolved' };
    return {};
  });
  const remote = new Remote(fake);
  assert.deepEqual(await remote.setAllowedSenders(['Bank.example']), ['bank.example']);
  assert.deepEqual(fake.calls[0], { path: '/v1/settings/allowed_senders', method: 'PUT', body: { allowed_senders: ['Bank.example'] } });
  assert.deepEqual(await remote.reparseEmail('f/1'), { status: 'resolved' });
  await remote.setAutoMerge(false);
  assert.deepEqual(fake.calls.at(-1), { path: '/v1/settings', method: 'PATCH', body: { auto_merge: false } });
});
