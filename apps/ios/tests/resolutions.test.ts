// Filled-in emails and the entry sheet: each email resolution is a row written with its
// entry's create, follows the entry when a rejected create is corrected, goes with it on
// discard, and is sent once with the create's fields (a completed C4 resolve never changes).
// Each sheet saves once.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blankForm, type EntryForm } from '../src/entryForm.ts';
import { HttpError, NetworkError, StaleSessionError } from '../src/net.ts';
import type { Resolution, UnparsedEmail } from '../src/remote.ts';
import { Resolutions } from '../src/resolutions.ts';
import { SheetSaver, type Sheet } from '../src/sheets.ts';
import { FakeServer } from './support/fake-server.ts';
import { device } from './support/ledger.ts';

const email = (fingerprint: string): UnparsedEmail => ({
  fingerprint, sender: 'alerts@bank.example', subject: 'Card alert', received_at: '2026-12-01T08:00:00Z', snippet: '…', status: 'needs_review',
});
const form = (amount: string, extra: Partial<EntryForm> = {}) => blankForm({
  amount, payee: 'Hawker', category: 'Expenses:Food', source: 'Assets:Cash', date: '2026-12-01', ...extra,
});

async function setup() {
  const server = new FakeServer();
  const phone = await device();
  phone.engine.setTransport(server.transport('phone'));
  const answers = new Map<string, () => unknown>();
  const sent: { fingerprint: string; resolution: Resolution }[] = [];
  const resolutions = new Resolutions((work) => work(phone.client), {
    resolveEmail: async (fingerprint, resolution) => {
      sent.push({ fingerprint, resolution });
      await answers.get(fingerprint)?.();
    },
  });
  const saver = new SheetSaver();
  const fill = (fingerprint: string, amount: string) => saver.save(phone.engine, { kind: 'email', email: email(fingerprint), initial: blankForm() }, form(amount), '*');
  const rows = async () => Object.fromEntries((await resolutions.all()).map((row) => [row.fingerprint, row]));
  return {
    server, phone, answers, sent, resolutions, saver, fill, rows,
    finish: async () => { phone.engine.setTransport(null); await phone.close(); },
  };
}

test('a filled-in email is queued with its entry, once, and concurrent fills all keep their resolution', async () => {
  const { phone, fill, rows, finish } = await setup();
  try {
    await Promise.all([fill('a', '4.50'), fill('b', '5.00'), fill('c', '6.00')]);
    assert.deepEqual(Object.keys(await rows()).sort(), ['a', 'b', 'c'], 'no resolution is lost to a read-modify-write');
    const entries = async () => (await phone.log.all()).filter((op) => (op.body as { entry?: { type: string } }).entry?.type === 'transaction');
    for (const [fingerprint, row] of Object.entries(await rows())) {
      assert.ok((await entries()).some((op) => op.opId === row.opId), `${fingerprint} points at its entry`);
    }
    // Filling the same email again is refused, and adds no second entry.
    await assert.rejects(fill('a', '4.50'), /already filled in/);
    assert.equal((await entries()).length, 3);
  } finally { await finish(); }
});

test('a resolution waits for its synced op, survives 409 and offline, and a permanent refusal stays visible', async () => {
  const { phone, fill, answers, sent, resolutions, rows, finish } = await setup();
  try {
    for (const fingerprint of ['ok', 'early', 'offline', 'gone']) await fill(fingerprint, '4.50');
    await resolutions.flush();
    assert.equal(sent.length, 0, 'nothing is sent before its entry is on the server');

    await phone.engine.sync();
    answers.set('early', () => { throw new HttpError(409, 'stale_target', 'push first'); });
    answers.set('offline', () => { throw new NetworkError('offline'); });
    answers.set('gone', () => { throw new HttpError(404, 'not_found', 'No such email.'); });
    await resolutions.flush();
    const after = await rows();
    assert.deepEqual(Object.keys(after).sort(), ['early', 'gone', 'offline']);
    assert.deepEqual([after.early.state, after.offline.state], ['waiting', 'waiting']);
    assert.deepEqual([after.gone.state, after.gone.reason], ['failed', 'No such email.']);
    assert.equal(sent.find((item) => item.fingerprint === 'ok')!.resolution.amount, '4.50');

    answers.clear();
    await Promise.all([resolutions.flush(), resolutions.flush()]);
    assert.deepEqual(Object.keys(await rows()), ['gone'], 'a failed one is not retried by itself');
    await resolutions.retry('gone');
    await resolutions.flush();
    assert.deepEqual(await rows(), {});
  } finally { await finish(); }
});

test('only 409 stale_target waits; another 409 or 4xx stops and shows, and a replaced sign-in ends the flush', async () => {
  const { phone, fill, answers, sent, resolutions, rows, finish } = await setup();
  try {
    for (const fingerprint of ['stale', 'conflict', 'invalid', 'slow', 'next']) await fill(fingerprint, '4.50');
    await phone.engine.sync();
    answers.set('stale', () => { throw new HttpError(409, 'stale_target', 'The resolving op has not been committed'); });
    answers.set('conflict', () => { throw new HttpError(409, 'conflict', 'Something else changed'); });
    answers.set('invalid', () => { throw new HttpError(400, 'invalid_request', 'Invalid amount'); });
    answers.set('slow', () => { throw new HttpError(429, 'rate_limited', 'Slow down'); });
    answers.set('next', () => { throw new StaleSessionError(); });
    await resolutions.flush();
    const after = await rows();
    assert.deepEqual(Object.fromEntries(Object.entries(after).map(([key, row]) => [key, row.state])),
      { stale: 'waiting', conflict: 'failed', invalid: 'failed', slow: 'waiting', next: 'waiting' });
    assert.equal(after.conflict.reason, 'Something else changed');

    // After a sign-in was replaced nothing more goes out in that flush.
    answers.clear();
    answers.set('stale', () => { throw new StaleSessionError(); });
    const before = sent.length;
    await resolutions.flush();
    assert.deepEqual(sent.slice(before).map((item) => item.fingerprint), ['stale']);
  } finally { await finish(); }
});

test('an edit of an entry made from an email changes nothing queued: the resolve carries the create’s fields', async () => {
  const { phone, saver, sent, resolutions, rows, finish } = await setup();
  try {
    await saver.save(phone.engine, { kind: 'email', email: email('a'), initial: blankForm() }, form('4.50'), '!');
    const [draft] = (await phone.engine.state()).directives().filter((directive) => directive.entry.type === 'transaction');
    await saver.save(phone.engine, { kind: 'edit', draft: { id: draft.id, entry: draft.entry as never, pending: false, duplicates: [] }, initial: blankForm() },
      form('4.80'), '!');
    assert.equal((await rows()).a.fields.amount, '4.50');
    await phone.engine.sync();
    await resolutions.flush();
    await resolutions.flush();
    assert.deepEqual(sent.map((item) => [item.resolution.op_id, item.resolution.amount]), [[draft.id, '4.50']]);
    assert.deepEqual(await rows(), {});
  } finally { await finish(); }
});

test('correcting a rejected email entry carries its resolution over; discarding it brings the email back', async () => {
  const { server, phone, fill, rows, saver, resolutions, sent, finish } = await setup();
  try {
    server.reject = (op) => (op.op === 'create' && op.entry.type === 'transaction' && op.entry.payee === 'Hawker'
      ? { code: 'invariant', reason: 'Closed account' } : null);
    await fill('a', '4.50');
    await fill('b', '7.00');
    await phone.engine.sync();
    const conflicts = await phone.engine.conflicts();
    assert.equal(conflicts.length, 2);
    const before = await rows();
    const rejectedA = conflicts.find((op) => op.opId === before.a.opId)!;
    const rejectedB = conflicts.find((op) => op.opId === before.b.opId)!;
    assert.ok(rejectedA && rejectedB);

    server.reject = null;
    const sheet: Sheet = { kind: 'rejected', op: rejectedA, initial: blankForm() };
    await saver.save(phone.engine, sheet, form('4.60', { payee: 'Hawker Centre' }), '*');
    const moved = (await rows()).a;
    assert.notEqual(moved.opId, rejectedA.opId, 'the resolution follows the corrected entry');
    assert.equal(moved.fields.amount, '4.60');
    assert.ok(!(await phone.log.all()).some((op) => op.opId === rejectedA.opId), 'the rejected op is gone');

    await phone.engine.discard([rejectedB.opId]);
    assert.equal((await rows()).b, undefined, 'the email is back in the inbox');

    await phone.engine.sync();
    await resolutions.flush();
    assert.deepEqual(sent.map((item) => [item.fingerprint, item.resolution.op_id, item.resolution.amount]), [['a', moved.opId, '4.60']]);
  } finally { await finish(); }
});

test('a sheet saves once, however often Save is tapped while it is being written', async () => {
  const { phone, saver, finish } = await setup();
  try {
    for (const sheet of [
      { kind: 'new', initial: blankForm() },
      { kind: 'email', email: email('x'), initial: blankForm() },
    ] as Sheet[]) {
      const taps = await Promise.all([
        saver.save(phone.engine, sheet, form('3.00'), '*'), saver.save(phone.engine, sheet, form('3.00'), '!'),
        saver.save(phone.engine, sheet, form('3.00'), '*'),
      ]);
      assert.deepEqual(taps, [true, false, false]);
      assert.equal(await saver.save(phone.engine, sheet, form('3.00'), '*'), false, 'a saved sheet does not save again');
    }
    const entries = (await phone.log.all()).filter((op) => (op.body as { entry?: { type: string } }).entry?.type === 'transaction');
    assert.equal(entries.length, 2);
  } finally { await finish(); }
});
