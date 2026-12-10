// The C4 inbox, settings and activity client against a scripted server.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpError, NetworkError } from '../src/net.ts';
import { Remote, ResolutionQueue, type Caller, type Resolution } from '../src/remote.ts';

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
  assert.deepEqual((await remote.activity()).map((item) => item.id), ['1']);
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

test('a resolution waits until its entry is synced, survives 409 and network failures, and is dropped on other refusals', async () => {
  let stored: string | undefined;
  const store = { get: async () => stored, set: async (value: string | null) => { stored = value ?? undefined; } };
  const synced = new Set<string>();
  const answers = new Map<string, () => void>();
  const sent: string[] = [];
  const queue = new ResolutionQueue(store, {
    resolveEmail: async (fingerprint: string, resolution: Resolution) => {
      sent.push(`${fingerprint}:${resolution.op_id}`);
      answers.get(fingerprint)?.();
    },
  });
  for (const fingerprint of ['ok', 'early', 'offline', 'gone']) await queue.add(fingerprint, { op_id: `op-${fingerprint}`, amount: '4.50' });

  await queue.flush(async (opId) => synced.has(opId));
  assert.equal(sent.length, 0, 'nothing is sent before its entry is on the server');

  for (const fingerprint of ['ok', 'early', 'offline', 'gone']) synced.add(`op-${fingerprint}`);
  answers.set('early', () => { throw new HttpError(409, 'stale_target', 'push first'); });
  answers.set('offline', () => { throw new NetworkError('offline'); });
  answers.set('gone', () => { throw new HttpError(404, 'not_found', 'no such email'); });
  await queue.flush(async (opId) => synced.has(opId));
  assert.deepEqual(Object.keys(await queue.waiting()).sort(), ['early', 'offline']);

  answers.clear();
  await Promise.all([queue.flush(async () => true), queue.flush(async () => true)]);
  assert.deepEqual(await queue.waiting(), {});
  assert.equal(stored, undefined);
  assert.equal(sent.filter((item) => item.startsWith('early')).length, 2, 'concurrent flushes share one pass');
});
