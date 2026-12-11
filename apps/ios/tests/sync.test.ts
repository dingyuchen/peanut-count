import app from '../app.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transactions } from '../src/db/queries.ts';
import { HttpError, NetworkError, request } from '../src/net.ts';
import { ReplicaFaultError, SyncEngine, type PullPage } from '../src/sync/engine.ts';
import {
  amendOp, createOp, dismissDuplicateOp, posting, transaction, unmergeOp, voidOp, type Op,
} from '../src/ops.ts';
import { FakeServer } from './support/fake-server.ts';
import { coffee } from './support/ops.ts';
import { device } from './support/ledger.ts';

type Device = Awaited<ReturnType<typeof device>>;

async function connect(server: FakeServer, options = {}): Promise<Device & { finish(): Promise<void> }> {
  const phone = await device(options);
  phone.engine.setTransport(server.transport(`device-${Math.random()}`));
  return { ...phone, finish: async () => { phone.engine.setTransport(null); await phone.close(); } };
}

const states = async (phone: Device) => Object.fromEntries((await phone.log.all()).map((op) => [op.opId, op.state]));
const last = (ids: string[]): string => ids.at(-1)!;
const rows = (phone: Device) => transactions((work) => work(phone.client));

test('the outbox moves ops from pending to synced and takes the server\'s seq and canonical body', async () => {
  const server = new FakeServer();
  const phone = await connect(server);
  try {
    // Before its first pull the phone does not know the server opened Assets:Cash, so it
    // opens both accounts itself, in front of the entry that needs them.
    const [openCash, open, entry] = await phone.engine.submit(() => [coffee()]);
    assert.deepEqual(Object.values(await states(phone)), ['pending', 'pending', 'pending']);
    let [row] = await rows(phone);
    assert.equal(row.id, entry);
    assert.equal(row.pending, true);
    assert.deepEqual(row.lines.map((line) => [line.account, line.number]), [['Assets:Cash', '-4.50'], ['Expenses:Coffee', '4.50']]);

    const report = await phone.engine.sync();
    assert.equal(report.pushed, 2);
    const log = await phone.log.all();
    assert.equal(log.some((op) => op.opId === openCash), false, 'the pull showed Assets:Cash open, so that open was dropped');
    assert.deepEqual(log.map((op) => [op.opId, op.state]), [
      [server.log[0].op_id, 'synced'], [server.log[1].op_id, 'synced'], [open, 'synced'], [entry, 'synced'],
    ]);
    assert.deepEqual(log.map((op) => op.seq), [1, 2, 3, 4]);
    assert.equal(await phone.log.cursor(), 4);
    [row] = await rows(phone);
    assert.equal(row.pending, false);
    assert.equal(phone.engine.status.pending, 0);
    assert.equal(phone.engine.status.phase, 'idle');
  } finally {
    await phone.finish();
  }
});

test('pulls page by page until the server has no more', async () => {
  const server = new FakeServer();
  const writer = await connect(server);
  const reader = await connect(server, { pullLimit: 500 });
  try {
    await writer.engine.submit(() => Array.from({ length: 1199 }, (_, index) => coffee('2026-11-02', `${index + 1}.00`)));
    await writer.engine.sync();
    assert.equal(server.head, 1202);
    assert.deepEqual(server.pushes.map((push) => push.ops.length), [500, 500, 200], 'the outbox is chunked by the op limit');
    server.pulls = 0;
    const report = await reader.engine.sync();
    assert.equal(report.pulled, 1202);
    assert.equal(server.pulls, 3);
    assert.equal(await reader.log.cursor(), 1202);
    assert.equal((await rows(reader)).length, 1199);
  } finally {
    await writer.finish();
    await reader.finish();
  }
});

test('a push whose response was lost is retried with the same op ids and keeps its first seq', async () => {
  const server = new FakeServer();
  const phone = await connect(server);
  try {
    const [, entry] = await phone.engine.submit(() => [coffee()]);
    server.loseResponses = 1;
    await assert.rejects(phone.engine.sync(), NetworkError);
    assert.equal(phone.engine.status.phase, 'offline');
    assert.equal((await states(phone))[entry], 'pending');
    const committed = server.log.find((op) => op.op_id === entry)!.seq;
    // The retry pulls the committed ops first, so nothing is left to push.
    await phone.engine.sync();
    assert.equal((await states(phone))[entry], 'synced');
    assert.equal(server.log.filter((op) => op.op_id === entry).length, 1);
    assert.equal((await phone.log.all()).find((op) => op.opId === entry)!.seq, committed);

    // Pushing an op the server already has returns its original seq.
    const again = server.push({ device_id: 'x', base_seq: 0, ops: [{ op_id: entry, body: coffee() }] });
    assert.deepEqual(again.accepted.map((op) => op.seq), [committed]);
  } finally {
    await phone.finish();
  }
});

test('a rejected op becomes a conflict, and so does a pending op that depends on it', async () => {
  const server = new FakeServer();
  server.reject = (op) => (op.op === 'create' && op.entry.type === 'transaction' && op.entry.payee === 'Bad'
    ? { code: 'invariant', reason: 'balance for Assets:Cash is wrong' } : null);
  const phone = await connect(server);
  try {
    const bad = last(await phone.engine.submit(() => [coffee('2026-11-02', '4.50', 'Bad', '!')]));
    const good = last(await phone.engine.submit(() => [coffee('2026-11-03', '3.00', 'Good')]));
    const report = await phone.engine.sync();
    assert.equal(report.rejected, 1);
    const log = await phone.log.all();
    const rejected = log.find((op) => op.opId === bad)!;
    assert.deepEqual([rejected.state, rejected.code, rejected.reason], ['conflict', 'invariant', 'balance for Assets:Cash is wrong']);
    assert.equal(log.find((op) => op.opId === good)!.state, 'synced');
    assert.deepEqual((await rows(phone)).map((row) => row.payee), ['Good'], 'a conflict leaves the ledger');
    assert.equal(phone.engine.status.conflicts, 1);

    // An edit queued on top of the rejected draft has no target once the draft is gone.
    server.reject = null;
    await phone.engine.retry([bad]);
    const [amend] = await phone.engine.submit(() => [amendOp(bad, transaction({
      date: '2026-11-02', payee: 'Fixed', narration: 'Coffee', flag: '!',
      postings: [posting('Assets:Cash', '-4.50', 'SGD'), posting('Expenses:Coffee', '4.50', 'SGD')],
    }))]);
    server.reject = (op) => (op.op === 'create' && op.entry.type === 'transaction' && op.entry.payee === 'Bad'
      ? { code: 'invariant', reason: 'still wrong' } : null);
    await phone.engine.sync();
    const after = await phone.log.all();
    assert.equal(after.find((op) => op.opId === bad)!.state, 'conflict');
    const dependent = after.find((op) => op.opId === amend)!;
    assert.deepEqual([dependent.state, dependent.code], ['conflict', 'stale_target']);
    assert.equal(server.log.some((op) => op.op_id === amend), false, 'a conflict is never pushed');

    await phone.engine.discard([bad, amend]);
    assert.equal(phone.engine.status.conflicts, 0);
    assert.deepEqual((await phone.log.all()).filter((op) => op.state !== 'synced'), []);
  } finally {
    await phone.finish();
  }
});

test('rebase: a pending edit becomes a conflict when a pull shows its target was voided elsewhere', async () => {
  const server = new FakeServer();
  const phone = await connect(server);
  const tablet = await connect(server);
  try {
    const email = server.ingestEmail({ date: '2026-11-04', merchant: 'SQ *KOPI', amount: '2.40' });
    await phone.engine.sync();
    await tablet.engine.sync();
    // Offline, the phone confirms the draft while the tablet voids it.
    phone.engine.setTransport(null);
    const confirm = transaction({
      date: '2026-11-04', payee: 'Kopi', narration: 'Card purchase', meta: { source: 'email' },
      postings: [posting('Assets:Cash', '-2.40', 'SGD'), posting('Expenses:Uncategorized', '2.40', 'SGD')],
    });
    const [amend] = await phone.engine.submit(() => [amendOp(email.op_id, confirm)]);
    assert.equal((await rows(phone))[0].flag, '*', 'the confirmation shows at once');
    await tablet.engine.submit(() => [voidOp(email.op_id)]);
    await tablet.engine.sync();

    phone.engine.setTransport(server.transport('phone'));
    await phone.engine.sync();
    const op = (await phone.log.all()).find((record) => record.opId === amend)!;
    assert.deepEqual([op.state, op.code], ['conflict', 'merged']);
    assert.match(op.reason!, /was voided/);
    assert.equal(server.pushes.filter((push) => push.ops.some((pushed) => pushed.op_id === amend)).length, 0);
    assert.deepEqual(await rows(phone), [], 'the voided draft leaves the ledger');
  } finally {
    await phone.finish();
    await tablet.finish();
  }
});

test('an annotated body with a duplicate hint replaces the pushed body, and Keep both clears it', async () => {
  const server = new FakeServer();
  const phone = await connect(server);
  try {
    server.ingestEmail({ date: '2026-11-02', merchant: 'SQ *BLUE BOTTLE', amount: '4.50' });
    server.ingestEmail({ date: '2026-11-02', merchant: 'SQ *BLUE BOTTLE', amount: '4.50' });
    const manual = last(await phone.engine.submit(() => [coffee()]));
    await phone.engine.sync();
    const stored = (await phone.log.all()).find((op) => op.opId === manual)!;
    const body = stored.body as { entry: { flag: string; meta: Record<string, string> } };
    assert.equal(body.entry.flag, '!');
    // Both alerts score the same, so the hint lists them by id (OPS.md "Matcher").
    const emails = server.log.filter((op) => op.author === 'email').map((op) => op.op_id).sort();
    assert.equal(body.entry.meta.possible_duplicate_of, emails.join(','));
    const row = (await rows(phone)).find((entry) => entry.id === manual)!;
    assert.equal(row.flag, '!');
    assert.equal(row.meta.possible_duplicate_of, emails.join(','));

    await phone.engine.submit(() => [dismissDuplicateOp(manual)]);
    await phone.engine.sync();
    const after = (await rows(phone)).find((entry) => entry.id === manual)!;
    assert.equal(after.meta.possible_duplicate_of, undefined);
    assert.equal(after.flag, '!', 'the entry stays a draft');
  } finally {
    await phone.finish();
  }
});

test('device ↔ email auto-merge in both arrival orders, and Undo restores both entries', async () => {
  const server = new FakeServer();
  const phone = await connect(server);
  try {
    // Email first, then the manual entry: the server merges as it commits the push.
    const first = server.ingestEmail({ date: '2026-11-02', merchant: 'SQ *BLUE BOTTLE', amount: '4.50' });
    const manual = last(await phone.engine.submit(() => [coffee()]));
    await phone.engine.sync();
    let state = await phone.engine.state();
    assert.equal(state.get(first.op_id)!.status, 'merged');
    const kept = state.get(manual)!.entry;
    assert.equal(kept.type === 'transaction' && kept.flag, undefined, 'the kept entry is confirmed');
    assert.equal(kept.type === 'transaction' && kept.meta?.auto_merged, 'true');
    assert.deepEqual(kept.type === 'transaction' && kept.links, first.body.op === 'create' && first.body.entry.type === 'transaction'
      ? first.body.entry.links : null);
    const [merge] = state.merges();
    assert.deepEqual([merge.keep, merge.absorb, merge.auto, state.undoable(merge)], [manual, first.op_id, true, true]);
    assert.deepEqual((await rows(phone)).map((row) => row.id), [manual], 'the absorbed email leaves the ledger');

    // Undo: an unmerge through the outbox.
    await phone.engine.submit(() => [unmergeOp(merge.opId)]);
    assert.deepEqual((await rows(phone)).map((row) => row.id).sort(), [first.op_id, manual].sort(), 'undo shows at once');
    await phone.engine.sync();
    state = await phone.engine.state();
    assert.equal(state.get(first.op_id)!.status, 'active');
    const original = coffee();
    assert.deepEqual(state.get(manual)!.entry, original.op === 'create' ? original.entry : null);

    // Manual entry first, then the email: the merge arrives in the next pull.
    const lunch = last(await phone.engine.submit(() => [coffee('2026-11-05', '12.00', 'Hawker')]));
    await phone.engine.sync();
    const email = server.ingestEmail({ date: '2026-11-06', merchant: 'HAWKER CTR', amount: '12.00' });
    await phone.engine.sync();
    state = await phone.engine.state();
    assert.equal(state.get(email.op_id)!.status, 'merged');
    assert.equal(state.merges().at(-1)!.keep, lunch);
    const lunchEntry = state.get(lunch)!.entry;
    assert.equal(lunchEntry.type === 'transaction' && lunchEntry.meta?.bank_merchant, 'HAWKER CTR');
  } finally {
    await phone.finish();
  }
});

test('the outbox is split by the byte limit, and halved again when the server answers 413', async () => {
  const server = new FakeServer();
  const phone = await connect(server, { maxPushBytes: 4096 });
  try {
    await phone.engine.submit(() => Array.from({ length: 40 }, (_, index) => coffee('2026-11-02', `${index + 1}.00`)));
    await phone.engine.sync();
    assert.ok(server.pushes.length > 1);
    assert.ok(server.pushes.every((push) => Buffer.byteLength(JSON.stringify(push)) <= 4096));
    assert.equal(phone.engine.status.pending, 0);

    server.pushes.length = 0;
    server.maxOps = 4;
    await phone.engine.submit(() => Array.from({ length: 10 }, (_, index) => coffee('2026-11-03', `${index + 1}.00`)));
    const report = await phone.engine.sync();
    assert.equal(report.pushed, 10);
    assert.ok(server.pushes.filter((push) => push.ops.length <= 4).length >= 3);

    // A single op the server will never take is set aside as a conflict.
    server.maxOps = 0;
    const [entry] = await phone.engine.submit(() => [coffee('2026-11-04', '1.00')]);
    await phone.engine.sync();
    const op = (await phone.log.all()).find((record) => record.opId === entry)!;
    assert.deepEqual([op.state, op.code], ['conflict', 'too_large']);
  } finally {
    await phone.finish();
  }
});

test('offline → online: entries made offline sync, and one merges with an email that arrived meanwhile', async () => {
  const server = new FakeServer();
  const phone = await connect(server);
  try {
    await phone.engine.sync();
    // Airplane mode.
    server.online = false;
    const made = [];
    for (const [date, amount, payee] of [['2026-11-10', '4.50', 'Blue Bottle'], ['2026-11-10', '18.20', 'Grab'], ['2026-11-11', '60.00', 'NTUC']]) {
      made.push((await phone.engine.submit(() => [coffee(date, amount, payee)])).at(-1)!);
    }
    await assert.rejects(phone.engine.sync(), NetworkError);
    assert.equal(phone.engine.status.phase, 'offline');
    assert.equal(phone.engine.status.pending, 4, 'one account open and three entries wait in the outbox');
    assert.deepEqual((await rows(phone)).map((row) => [row.payee, row.pending]).sort(),
      [['Blue Bottle', true], ['Grab', true], ['NTUC', true]], 'they show at once, marked as not synced');

    // Meanwhile the bank's email for the coffee reaches the server.
    const email = server.ingestEmail({ date: '2026-11-10', merchant: 'SQ *BLUE BOTTLE', amount: '4.50' });

    // Back online.
    server.online = true;
    const report = await phone.engine.sync();
    assert.equal(report.pushed, 4);
    assert.equal(phone.engine.status.phase, 'idle');
    assert.equal(phone.engine.status.pending, 0);
    const state = await phone.engine.state();
    assert.equal(state.get(email.op_id)!.status, 'merged');
    assert.equal(state.merges()[0].keep, made[0]);
    const listed = await rows(phone);
    assert.deepEqual(listed.map((row) => row.id).sort(), [...made].sort());
    assert.ok(listed.every((row) => !row.pending && row.flag === '*'));
    assert.equal(await phone.log.cursor(), server.head);
  } finally {
    await phone.finish();
  }
});

test('an account opened offline on two devices: the later open is dropped and its entries still sync', async () => {
  const server = new FakeServer();
  const phone = await connect(server);
  const tablet = await connect(server);
  try {
    await phone.engine.sync();
    await tablet.engine.sync();
    const [phoneOpen] = await phone.engine.submit(() => [coffee('2026-11-01', '3.00')]);
    const [tabletOpen, tabletEntry] = await tablet.engine.submit(() => [coffee('2026-11-02', '5.00')]);
    await phone.engine.sync();
    await tablet.engine.sync();
    const log = await tablet.log.all();
    assert.equal(log.some((op) => op.opId === tabletOpen), false, 'the redundant open is gone');
    assert.equal(log.find((op) => op.opId === tabletEntry)!.state, 'synced');
    assert.equal(server.log.filter((op) => op.body.op === 'create' && op.body.entry.type === 'open'
      && op.body.entry.account === 'Expenses:Coffee').map((op) => op.op_id).join(), phoneOpen);
    assert.equal(tablet.engine.status.conflicts, 0);
  } finally {
    await phone.finish();
    await tablet.finish();
  }
});

test('local checks reject an unbalanced entry before it is queued', async () => {
  const phone = await device();
  try {
    await assert.rejects(phone.engine.submit(() => [createOp(transaction({
      date: '2026-11-02', narration: 'Oops',
      postings: [posting('Assets:Cash', '-4.50', 'SGD'), posting('Expenses:Coffee', '4.00', 'SGD')],
    }))]), { code: 'invariant', message: 'transaction is out of balance by -0.5 SGD' });
    assert.deepEqual(await phone.log.all(), []);
    assert.deepEqual(await rows(phone), []);
    // The failed call applied an open first; the next call starts from the log again.
    await phone.engine.submit(() => [coffee()]);
    assert.equal((await phone.log.all()).length, 3);
  } finally {
    await phone.close();
  }
});

test('a rebuild after a restart matches the rows written incrementally', async () => {
  const server = new FakeServer();
  const phone = await connect(server);
  try {
    server.ingestEmail({ date: '2026-11-02', merchant: 'SQ *BLUE BOTTLE', amount: '4.50' });
    await phone.engine.submit(() => [coffee(), coffee('2026-11-03', '9.00', 'Other', '!')]);
    await phone.engine.sync();
    await phone.engine.submit(() => [coffee('2026-11-04', '1.00')]);
    const before = await phone.log.snapshot();
    const restarted = new SyncEngine(phone.log);
    await restarted.rebase();
    assert.deepEqual(await phone.log.snapshot(), before);
  } finally {
    await phone.finish();
  }
});

test('an open refused because another device opened the account between pull and push is dropped, not left in review', async () => {
  const server = new FakeServer();
  const phone = await device();
  const tablet = await connect(server);
  try {
    // The tablet pushes its open of Expenses:Coffee right after the phone's first pull.
    let raced = false;
    const transport = server.transport('phone');
    phone.engine.setTransport({ ...transport, pull: async (since, limit) => {
      const page = await transport.pull(since, limit);
      if (!raced && since > 0) {
        raced = true;
        await tablet.engine.sync();
      }
      return page;
    } });
    await phone.engine.sync();
    await tablet.engine.submit(() => [coffee('2026-11-02', '5.00')]);
    const [phoneOpen, phoneEntry] = await phone.engine.submit(() => [coffee('2026-11-01', '3.00')]);
    await phone.engine.sync();
    assert.ok(raced);
    const log = await phone.log.all();
    assert.equal(log.some((op) => op.opId === phoneOpen), false, 'the refused open is gone');
    assert.equal(log.find((op) => op.opId === phoneEntry)!.state, 'synced');
    assert.equal(phone.engine.status.conflicts, 0);
    assert.deepEqual(await phone.engine.conflicts(), []);
  } finally {
    phone.engine.setTransport(null);
    await phone.close();
    await tablet.finish();
  }
});

test('a committed op this app cannot read stops sync and edits, and the ledger keeps its last good state', async () => {
  const server = new FakeServer();
  const phone = await connect(server);
  try {
    await phone.engine.submit(() => [coffee()]);
    await phone.engine.sync();
    const [local] = (await phone.engine.submit(() => [coffee('2026-11-03', '2.00')])).slice(-1);
    const before = await rows(phone);
    // A newer client wrote an op this one cannot read; a readable op follows it.
    // (The core cannot read it either, so the email after it skips the matcher.)
    server.log.push({ seq: server.head + 1, op_id: 'from-the-future', author: 'tablet', body: { op: 'teleport' } as never });
    server.matcher = false;
    server.ingestEmail({ date: '2026-11-02', merchant: 'Later', amount: '7.00' });
    const pushes = server.pushes.length;

    await assert.rejects(phone.engine.sync(), (error: unknown) => error instanceof ReplicaFaultError && error.opId === 'from-the-future');
    assert.equal(phone.engine.status.phase, 'error');
    assert.equal(phone.engine.status.fault?.opId, 'from-the-future');
    assert.match(phone.engine.status.message!, /can’t read a change from the server/);
    assert.equal(server.pushes.length, pushes, 'nothing is pushed onto a ledger this app does not know');
    assert.deepEqual(await rows(phone), before, 'the rows keep the last good state');
    assert.equal((await phone.log.all()).find((op) => op.opId === local)!.state, 'pending', 'the outbox is not rebased');
    await assert.rejects(phone.engine.submit(() => [coffee('2026-11-04')]), ReplicaFaultError);
    // A restart does not hide it either.
    const restarted = new SyncEngine(phone.log);
    await restarted.rebase();
    assert.equal(restarted.status.fault?.opId, 'from-the-future');
    assert.deepEqual(await rows(phone), before);
  } finally {
    await phone.finish();
  }
});

test('an accepted op waits, staged, for the pull that reaches it; a restart in between folds nothing out of order', async () => {
  const server = new FakeServer();
  const phone = await device();
  try {
    const transport = server.transport('phone');
    // An email lands between the phone's pull and its push, and the network drops right
    // after the push is answered, before the gap is pulled.
    let email: { seq: number } | null = null;
    phone.engine.setTransport({ ...transport, push: async (request) => {
      email ??= server.ingestEmail({ date: '2026-11-02', merchant: 'Hawker', amount: '6.00' });
      const response = await transport.push(request);
      server.online = false;
      return response;
    } });
    await phone.engine.sync();
    const ids = await phone.engine.submit(() => [coffee()]);
    await assert.rejects(phone.engine.sync(), NetworkError);
    const staged = (await phone.log.all()).filter((op) => ids.includes(op.opId));
    assert.ok(email);
    const { seq } = email as { seq: number };
    assert.ok(staged.length && staged.every((op) => op.state === 'pending' && op.seq! > seq), 'accepted, with a seq after the unpulled email');
    assert.equal(await phone.log.cursor(), seq - 1);

    const restarted = new SyncEngine(phone.log);
    await restarted.rebase();
    assert.equal(restarted.status.fault, undefined);
    assert.equal(restarted.status.conflicts, 0);
    server.online = true;
    restarted.setTransport(server.transport('phone'));
    const report = await restarted.sync();
    assert.equal(report.pushed, 0, 'staged ops are not pushed again');
    assert.ok((await phone.log.all()).every((op) => op.state === 'synced'));
    assert.equal(await phone.log.cursor(), server.head);
    restarted.setTransport(null);
  } finally {
    phone.engine.setTransport(null);
    await phone.close();
  }
});

// Timers the test fires by hand.
function manualTimers() {
  const pending = new Map<number, { work: () => void; delay: number }>();
  let next = 0;
  return {
    pending,
    delays: [] as number[],
    set(work: () => void, delay: number) {
      pending.set(++next, { work, delay });
      this.delays.push(delay);
      return next;
    },
    clear(handle: unknown) { pending.delete(handle as number); },
    fire() {
      const [[handle, { work }]] = [...pending];
      pending.delete(handle);
      work();
    },
  };
}

const settled = async (engine: SyncEngine) => {
  for (let turn = 0; turn < 200 && (engine as unknown as { running: unknown }).running; turn++) await new Promise((resolve) => setImmediate(resolve));
};

test('transient failures retry with capped, jittered backoff, honor Retry-After, and the network coming back retries at once', async () => {
  const server = new FakeServer();
  const timers = manualTimers();
  let jitter = 1;
  const phone = await device({ timers, random: () => jitter, retryBaseMs: 1000, retryMaxMs: 8000 });
  try {
    const transport = server.transport('phone');
    let answer: Error | null = null;
    phone.engine.setTransport({ ...transport, pull: async (since, limit) => {
      if (answer) throw answer;
      return transport.pull(since, limit);
    } });
    const ids = await phone.engine.submit(() => [coffee()]);
    timers.pending.clear();
    server.online = false;
    await assert.rejects(phone.engine.sync(), NetworkError);
    for (let attempt = 0; attempt < 5; attempt++) {
      timers.fire();
      await settled(phone.engine);
    }
    assert.deepEqual(timers.delays.slice(-6), [1000, 2000, 4000, 8000, 8000, 8000], 'doubling up to the cap');
    jitter = 0;
    timers.fire();
    await settled(phone.engine);
    assert.equal(timers.delays.at(-1), 4000, 'jittered down to half');
    assert.equal(phone.engine.status.phase, 'offline');
    assert.ok(phone.engine.status.retryAt);

    // The network comes back: the outbox goes now, with the same op ids.
    server.online = true;
    phone.engine.nudge();
    await settled(phone.engine);
    assert.equal(phone.engine.status.phase, 'idle');
    const pushed = server.pushes.flatMap((push) => push.ops.map((op) => op.op_id));
    assert.deepEqual(pushed, ids.filter((id) => pushed.includes(id)));
    assert.ok(pushed.includes(ids.at(-1)!), 'the entry went with the id it was given offline');
    assert.equal(timers.pending.size, 0, 'nothing left to retry');

    // 429 and 503 are retried, the server's Retry-After first; a 400 is not.
    answer = new HttpError(429, 'rate_limited', 'Slow down.', 30_000);
    await assert.rejects(phone.engine.sync(), HttpError);
    assert.equal(timers.delays.at(-1), 30_000);
    answer = new HttpError(503, 'unavailable', 'Try later.');
    timers.fire();
    await settled(phone.engine);
    assert.equal(timers.pending.size, 1);
    answer = new HttpError(400, 'bad_request', 'No.');
    timers.fire();
    await settled(phone.engine);
    assert.equal(timers.pending.size, 0, 'a permanent failure waits for the user');
    assert.equal(phone.engine.status.message, 'No.');

    // Signing out cancels a scheduled retry.
    answer = new HttpError(503, 'unavailable', 'Try later.');
    await assert.rejects(phone.engine.sync(), HttpError);
    assert.equal(timers.pending.size, 1);
    await phone.engine.detach();
    assert.equal(timers.pending.size, 0);
  } finally {
    phone.engine.setTransport(null);
    await phone.close();
  }
});

test('no automatic trigger comes before the server’s earliest retry time; a sync 409 stops and shows', async () => {
  const server = new FakeServer();
  const timers = manualTimers();
  let clock = 1_000_000;
  const phone = await device({ timers, now: () => clock, random: () => 1, retryBaseMs: 1000, retryMaxMs: 8000, debounceMs: 2000 });
  try {
    const transport = server.transport('phone');
    let answer: Error | null = null;
    let requests = 0;
    phone.engine.setTransport({ ...transport, pull: async (since, limit) => {
      requests += 1;
      if (answer) throw answer;
      return transport.pull(since, limit);
    } });
    const due = () => Math.min(...[...timers.pending.values()].map(({ delay }) => delay));

    for (const [asked, wait] of [[new HttpError(429, 'rate_limited', 'Slow down.', 30_000), 30_000], [new HttpError(429, 'rate_limited', 'Slow down.'), 1000],
      [new HttpError(503, 'unavailable', 'Try later.', 20_000), 20_000]] as const) {
      answer = asked;
      await assert.rejects(phone.engine.sync(), HttpError);
      const sent = requests;
      // A local edit (2 s debounce), the network coming back and the foreground all wait.
      await phone.engine.submit(() => [coffee()]);
      assert.ok(due() >= wait, `the edit's sync waits ${wait} ms, not ${due()}`);
      clock += wait / 2;
      phone.engine.nudge();
      assert.equal(await phone.engine.syncSoon(), null);
      await settled(phone.engine);
      assert.equal(requests, sent, 'nothing went out before the time the server named');
      assert.ok(phone.engine.status.retryAt! >= clock + wait / 2 - 1);
      // Then the scheduled round goes.
      clock += wait / 2;
      answer = null;
      timers.pending.clear();
      assert.notEqual(await phone.engine.syncSoon(), null);
      assert.ok(requests > sent, 'sent once the time has come');
    }

    // A 409 on sync is not retried by itself; it is shown.
    answer = new HttpError(409, 'conflict', 'The ledger changed.');
    timers.pending.clear();
    await assert.rejects(phone.engine.sync(), HttpError);
    assert.equal(timers.pending.size, 0, 'no retry is scheduled');
    assert.equal(phone.engine.status.phase, 'error');
    assert.equal(phone.engine.status.message, 'The ledger changed.');
  } finally {
    phone.engine.setTransport(null);
    await phone.close();
  }
});

test('after a permanent sync 409, edits, the foreground and the network send nothing until Sync now or a new session', async () => {
  const server = new FakeServer();
  const timers = manualTimers();
  const phone = await device({ timers, debounceMs: 2000 });
  try {
    let answer: Error | null = null;
    let requests = 0;
    let gate: Promise<void> | null = null;
    const connect = () => {
      const transport = server.transport('phone');
      phone.engine.setTransport({ ...transport, pull: async (since, limit) => {
        requests += 1;
        if (gate) await gate;
        if (answer) throw answer;
        return transport.pull(since, limit);
      } });
    };
    connect();
    await phone.engine.sync();
    // An edit made during the round is waiting for its debounce when the round fails for good.
    let release!: () => void;
    gate = new Promise((resolve) => { release = resolve; });
    answer = new HttpError(409, 'conflict', 'The ledger changed.');
    const failing = phone.engine.sync();
    await phone.engine.submit(() => [coffee()]);
    assert.equal(timers.pending.size, 1);
    gate = null;
    release();
    await assert.rejects(failing, HttpError);
    answer = null;
    const sent = requests;
    const waiting = phone.engine.status.pending;
    assert.equal(timers.pending.size, 0, 'the waiting debounce is dropped too');

    await phone.engine.submit(() => [coffee('2026-11-03', '5.00')]);
    assert.equal(timers.pending.size, 0, 'an edit schedules nothing');
    phone.engine.nudge();
    assert.equal(await phone.engine.syncSoon(), null, 'nor do the foreground and sign-in triggers');
    await settled(phone.engine);
    assert.equal(requests, sent, 'nothing was sent');
    assert.equal(phone.engine.status.pending, waiting + 1, 'the outbox keeps both edits');
    assert.deepEqual([phone.engine.status.phase, phone.engine.status.message], ['error', 'The ledger changed.'], 'the error stays shown');

    // Sync now recovers.
    await phone.engine.sync();
    assert.equal(phone.engine.status.pending, 0);
    assert.equal(phone.engine.status.phase, 'idle');
    await phone.engine.submit(() => [coffee('2026-11-04', '6.00')]);
    assert.equal(timers.pending.size, 1, 'automatic sync is back');
    timers.pending.clear();

    // So does a new session.
    answer = new HttpError(422, 'invalid', 'No.');
    await assert.rejects(phone.engine.sync(), HttpError);
    answer = null;
    phone.engine.nudge();
    await settled(phone.engine);
    assert.equal(phone.engine.status.pending, 1);
    connect();
    await phone.engine.syncSoon();
    assert.equal(phone.engine.status.pending, 0);
  } finally {
    phone.engine.setTransport(null);
    await phone.close();
  }
});

test('an activity undo is pushed exactly as served, key order included', async () => {
  // The Durable Object recognizes a stale undo by its body (OPS.md "Matcher"), so the app
  // queues the served body itself (present.ts activityCards), never a rebuilt or parsed one.
  const server = new FakeServer();
  const phone = await connect(server);
  try {
    const [, , draft] = await phone.engine.submit(() => [coffee('2026-11-02', '4.50', 'SQ *BLUE BOTTLE', '!')]);
    await phone.engine.sync();
    const served = JSON.parse(`{"target":"${draft}","op":"amend","entry":{"type":"transaction","date":"2026-11-02","flag":"!",`
      + '"payee":"SQ *BLUE BOTTLE","narration":"Coffee","postings":[{"units":{"number":"-4.50","currency":"SGD"},"account":"Assets:Cash"},'
      + '{"account":"Expenses:Uncategorized","units":{"currency":"SGD","number":"4.50"}}]}}') as Op;
    const [undo] = await phone.engine.submit(() => [served]);
    await phone.engine.sync();
    const pushed = server.pushes.flatMap((request) => request.ops).find((op) => op.op_id === undo);
    assert.equal(JSON.stringify(pushed?.body), JSON.stringify(served));
    assert.equal((await phone.log.counts()).pending, 0);
  } finally {
    await phone.finish();
  }
});

test('HTTP 426 stops sync without blocking local entries', async () => {
  const phone = await device();
  let requests = 0;
  const pull = () => {
    requests++;
    return request<PullPage>(async (url, init) => {
      assert.equal(url, 'https://edge.test/v1/sync');
      assert.equal(init.headers['X-Peanut-Client'], `ios/${app.expo.version}`);
      return { status: 426, ok: false, json: async () => ({ code: 'client_too_old', min_client_version: '2.0.0' }) };
    }, 'https://edge.test', '/v1/sync');
  };
  phone.engine.setTransport({ deviceId: 'test-phone', pull, push: async () => assert.fail('unexpected push') });
  try {
    await assert.rejects(phone.engine.sync(), { status: 426, message: 'Sync requires app version 2.0.0 or later.' });
    assert.equal(phone.engine.status.phase, 'update_required');
    assert.equal(phone.engine.status.retryAt, undefined);
    const entry = last(await phone.engine.submit(() => [coffee()]));
    assert.equal((await states(phone))[entry], 'pending');
    assert.equal((await rows(phone))[0].pending, true);

    phone.engine.nudge();
    assert.equal(await phone.engine.syncSoon(), null);
    await assert.rejects(phone.engine.sync(), { status: 426 });
    assert.equal(requests, 1);
  } finally {
    await phone.engine.detach();
    await phone.close();
  }
});
