import assert from 'node:assert/strict';
import { test } from 'node:test';
import { periodBounds, remaining, rollup, type Budget, type BudgetPosting } from '../src/budgets.ts';
import { formatDecimal, parseDecimal, twoDecimals } from '../src/decimal.ts';
import { materialize } from '../src/ledger/rows.ts';
import { replay } from '../src/ledger/replay.ts';
import { LedgerState } from '../src/ledger/state.ts';
import {
  OpError, amendOp, budgetEntry, createOp, dismissDuplicateOp, mergeOp, openEntry, posting, readOp, transaction,
  unmergeOp, voidOp, type Op, type TransactionEntry,
} from '../src/ops.ts';
import { uuidv7 } from '../src/uuid.ts';
import { withOpens } from '../src/sync/engine.ts';

const opens = ['Assets:Cash', 'Liabilities:Card', 'Expenses:Coffee', 'Expenses:Uncategorized', 'Expenses:Food', 'Expenses:Food:Dining']
  .map((account) => createOp(openEntry(account)));

const tx = (flag: '*' | '!', meta: Record<string, string> = {}, amount = '4.50', date = '2026-01-05'): TransactionEntry => transaction({
  date, flag, payee: 'Blue Bottle', narration: 'Coffee', meta,
  postings: [posting('Liabilities:Card', `-${amount}`, 'SGD'), posting('Expenses:Coffee', amount, 'SGD')],
});

const email = (meta: Record<string, string> = {}, amount = '4.50') => tx('!', { source: 'email', bank_merchant: 'SQ *BLUE BOTTLE', kind: 'purchase', ...meta }, amount);

function ledger(ops: [string, Op][]): LedgerState {
  const state = new LedgerState();
  opens.forEach((op, index) => state.apply(`open-${index}`, op, { check: true, pending: false }));
  for (const [id, op] of ops) state.apply(id, op, { check: true, pending: false });
  return state;
}

function code(run: () => unknown): string {
  try {
    run();
    return 'ok';
  } catch (error) {
    assert.ok(error instanceof OpError, String(error));
    return error.code;
  }
}

test('reads format 1 and format 2 bodies, and rejects malformed ones as schema errors', () => {
  const bare = { type: 'open', date: '2026-01-01', account: 'Assets:Cash' };
  assert.deepEqual(readOp(bare), { op: 'create', entry: bare });
  assert.deepEqual(readOp({ op: 'merge', keep: 'a', absorb: 'b', auto: true }), { op: 'merge', keep: 'a', absorb: 'b', auto: true });
  assert.deepEqual(readOp({ op: 'merge', keep: 'a', absorb: 'b', auto: false }), { op: 'merge', keep: 'a', absorb: 'b' });
  // The core writes `payee: null` and booking defaults into canonical bodies.
  const canonical = { op: 'create', entry: { type: 'transaction', date: '2026-01-02', payee: null, narration: 'x',
    postings: [{ account: 'Assets:Cash', units: { number: '1', currency: 'SGD' }, cost: null, price: null }] } };
  assert.equal(readOp(canonical).op, 'create');
  for (const bad of [
    { op: 'void', target: 'a', type: 'open' }, { op: 'void' }, { op: 'nope' }, { op: 'void', target: 'a', extra: 1 },
    { type: 'transaction', date: '2026-02-30', narration: 'x', postings: [] }, { type: 'weird', date: '2026-01-01' },
    { op: 'amend', target: 'a', entry: bare }, 'text', null,
  ]) assert.equal(code(() => readOp(bad)), 'schema', JSON.stringify(bad));
});

test('UUIDv7 ids are well formed and sort in creation order, even within one millisecond', () => {
  const ids = Array.from({ length: 5000 }, () => uuidv7(1_800_000_000_000));
  for (const id of ids) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual([...ids].sort(), ids);
  assert.equal(new Set(ids).size, ids.length);
  // A clock that steps back does not reorder ids.
  const later = uuidv7(1_700_000_000_000);
  assert.ok(later > ids.at(-1)!);
  assert.equal(parseInt(uuidv7(1_900_000_000_000).replace(/-/g, '').slice(0, 12), 16), 1_900_000_000_000);
});

test('decimals are exact', () => {
  assert.equal(formatDecimal(parseDecimal('-4.50')), '-4.5');
  assert.equal(twoDecimals('4.5'), '4.50');
  assert.equal(twoDecimals('-0.125'), '-0.13');
  assert.equal(twoDecimals('1234'), '1234.00');
  assert.throws(() => parseDecimal('+1'), /invalid decimal/);
  assert.throws(() => parseDecimal('1.'), /invalid decimal/);
});

test('op target rules follow OPS.md, with its error codes', () => {
  // Every target state of the OPS.md table.
  const base: [string, Op][] = [
    ['star', createOp(tx('*'))], ['draft', createOp(email({ possible_duplicate_of: 'star' }))], ['plain', createOp(tx('!'))],
    ['voided', createOp(email())], ['void-it', voidOp('voided')],
    ['absorbed', createOp(email())], ['keep', createOp(tx('*', {}, '4.50', '2026-01-06'))], ['merge-it', mergeOp('keep', 'absorbed')],
    ['budget', createOp(budgetEntry('2026-01-01', 'Expenses:Coffee', 'monthly', { number: '80', currency: 'SGD' }))],
    ['reversed', createOp(tx('*', {}, '9.00'))], ['reversal', createOp({ type: 'reverse', date: '2026-01-09', target: 'reversed' })],
  ];
  const draft = tx('!');
  const ops: Record<string, (target: string) => Op> = {
    amend: (target) => amendOp(target, target === 'budget' ? budgetEntry('2026-01-01', 'Expenses:Coffee', 'monthly', { number: '90', currency: 'SGD' }) : draft),
    void: voidOp,
    dismiss: dismissDuplicateOp,
    keep: (target) => mergeOp(target, 'draft'),
    absorb: (target) => mergeOp('star', target),
    reverse: (target) => createOp({ type: 'reverse', date: '2026-01-10', target }),
  };
  const expected: Record<string, Record<string, string>> = {
    missing: { amend: 'stale_target', void: 'stale_target', dismiss: 'stale_target', keep: 'stale_target', absorb: 'stale_target', reverse: 'stale_target' },
    voided: { amend: 'merged', void: 'merged', dismiss: 'merged', keep: 'merged', absorb: 'merged', reverse: 'merged' },
    absorbed: { amend: 'merged', void: 'merged', dismiss: 'merged', keep: 'merged', absorb: 'merged', reverse: 'merged' },
    star: { amend: 'invariant', void: 'invariant', dismiss: 'invariant', keep: 'ok', absorb: 'invariant', reverse: 'ok' },
    reversed: { amend: 'invariant', void: 'invariant', dismiss: 'invariant', keep: 'invariant', absorb: 'invariant', reverse: 'invariant' },
    draft: { amend: 'ok', void: 'ok', dismiss: 'ok', keep: 'invariant', absorb: 'ok', reverse: 'invariant' },
    plain: { amend: 'ok', void: 'ok', dismiss: 'invariant', keep: 'ok', absorb: 'invariant', reverse: 'invariant' },
    budget: { amend: 'ok', void: 'ok', dismiss: 'invariant', keep: 'invariant', absorb: 'invariant', reverse: 'invariant' },
    'open-0': { amend: 'invariant', void: 'invariant', dismiss: 'invariant', keep: 'invariant', absorb: 'invariant', reverse: 'invariant' },
    reversal: { amend: 'invariant', void: 'invariant', dismiss: 'invariant', keep: 'invariant', absorb: 'invariant', reverse: 'invariant' },
  };
  for (const [target, row] of Object.entries(expected)) {
    for (const [name, make] of Object.entries(ops)) {
      const state = ledger(base);
      const before = JSON.stringify(state.directives());
      const result = code(() => state.apply('new', make(target), { check: true, pending: true }));
      assert.equal(result, row[name], `${name} on ${target}`);
      if (result !== 'ok') assert.equal(JSON.stringify(state.directives()), before, 'a rejected op changes nothing');
    }
  }
  const state = ledger(base);
  assert.equal(code(() => state.apply('x', unmergeOp('nope'), { check: true, pending: true })), 'stale_target');
  assert.equal(code(() => state.apply('x', unmergeOp('star'), { check: true, pending: true })), 'invariant');
  assert.equal(code(() => state.apply('x', unmergeOp('merge-it'), { check: true, pending: true })), 'ok');
  assert.equal(code(() => state.apply('y', unmergeOp('merge-it'), { check: true, pending: true })), 'stale_target');
  assert.equal(code(() => state.apply('star', createOp(tx('*')), { check: true, pending: true })), 'invariant', 'duplicate op id');
});

test('merge then unmerge restores every row exactly', () => {
  const state = ledger([['manual', createOp(tx('!', { possible_duplicate_of: 'mail' }))], ['mail', createOp({ ...email(), links: ['email-8f3a1c'] })]]);
  const rows = () => JSON.stringify(state.directives().map((directive) => materialize(state, directive)));
  const before = rows();
  state.apply('m1', mergeOp('manual', 'mail', true), { check: true, pending: true });
  const kept = state.get('manual')!.entry as TransactionEntry;
  assert.equal(kept.flag, '!', 'an automatic merge does not confirm the draft');
  assert.deepEqual(kept.meta, { auto_merged: 'true', bank_merchant: 'SQ *BLUE BOTTLE', kind: 'purchase', source: 'email' });
  assert.deepEqual(kept.links, ['email-8f3a1c']);
  assert.equal(state.get('mail')!.status, 'merged');
  assert.deepEqual(state.merges().map((merge) => state.undoable(merge)), [true]);
  // A pending unmerge marks the rows it changes as pending; the content is restored.
  state.apply('u1', unmergeOp('m1'), { check: true, pending: false });
  assert.equal(rows(), before);
  assert.deepEqual(state.merges().map((merge) => [merge.undone, merge.undoneBy]), [[true, 'u1']]);
});

test('only a user merge confirms keep: an automatic merge leaves its flag, as the core does', () => {
  const flagAfter = (keepFlag: '*' | '!', auto: boolean, absorbed = email()) => {
    const state = ledger([['manual', createOp(tx(keepFlag))], ['mail', createOp(absorbed)]]);
    state.apply('m', mergeOp('manual', 'mail', auto), { check: true, pending: true });
    return (state.get('manual')!.entry as TransactionEntry).flag ?? '*';
  };
  assert.equal(flagAfter('!', true), '!', 'an auto-merged draft stays a draft for review');
  assert.equal(flagAfter('*', true), '*');
  assert.equal(flagAfter('!', false), '*', 'the user merging confirms it');
  assert.equal(flagAfter('*', false), '*');
  assert.equal(flagAfter('!', true, email({ kind: 'auth_hold' })), '!');
  assert.equal(flagAfter('!', false, email({ kind: 'auth_hold' })), '!', 'an absorbed hold never confirms');
  // The draft is still a draft: it can be amended, which a confirmed entry cannot.
  const state = ledger([['manual', createOp(tx('!'))], ['mail', createOp(email())]]);
  state.apply('m', mergeOp('manual', 'mail', true), { check: true, pending: true });
  assert.equal(code(() => state.apply('a', amendOp('manual', tx('*')), { check: true, pending: true })), 'ok');
});

test('voiding an edited draft past Undo ends its automatic merge and brings the email back', () => {
  const state = ledger([['manual', createOp(tx('!', { possible_duplicate_of: 'mail' }))], ['mail', createOp(email())]]);
  const emailRow = () => JSON.stringify(materialize(state, state.get('mail')!));
  const before = emailRow();
  state.apply('m1', mergeOp('manual', 'mail', true), { check: true, pending: false });
  assert.equal(code(() => state.apply('v0', voidOp('manual'), { check: true, pending: true })), 'invariant', 'Undo is the way back');
  const edited = { ...(state.get('manual')!.entry as TransactionEntry), narration: 'Flat white' };
  state.apply('e1', amendOp('manual', edited), { check: true, pending: false });
  assert.deepEqual(state.merges().map((merge) => state.undoable(merge)), [false]);
  const effect = state.apply('v1', voidOp('manual'), { check: true, pending: true });
  assert.deepEqual(effect.statusChanges, [['manual', 'voided'], ['mail', 'active']]);
  assert.equal(state.get('mail')!.status, 'active');
  assert.equal(emailRow().replace('"pending":1', '"pending":0'), before, 'the email is back exactly as it was');
  assert.deepEqual(state.merges().map(({ undone, ended, undoneBy }) => [undone, ended, undoneBy]), [[true, 'voided', 'v1']]);
  assert.equal(code(() => state.apply('u1', unmergeOp('m1'), { check: true, pending: true })), 'stale_target');
});

test('a confirming amend drops the duplicate hint, and a confirmed entry cannot be created with one', () => {
  const state = ledger([['d', createOp(tx('!', { possible_duplicate_of: 'x' }))]]);
  state.apply('a', amendOp('d', tx('*', { possible_duplicate_of: 'x' })), { check: true, pending: true });
  assert.equal((state.get('d')!.entry as TransactionEntry).meta, undefined);
  assert.equal(code(() => state.apply('c', createOp(tx('*', { possible_duplicate_of: 'x' })), { check: true, pending: true })), 'invariant');
});

test('hold → settled: the hold takes the settled amount, and an absorbed hold keeps keep a draft', () => {
  const hold = email({ kind: 'auth_hold' }, '40.00');
  const settled = email({ kind: 'purchase' }, '46.00');
  const state = ledger([['hold', createOp(hold)], ['settled', createOp(settled)], ['manual', createOp(tx('!', {}, '46.00'))]]);
  state.apply('m', mergeOp('hold', 'settled'), { check: true, pending: true });
  const merged = state.get('hold')!.entry as TransactionEntry;
  assert.deepEqual(merged.postings.map((line) => line.units.number), ['-46.00', '46.00']);
  assert.equal(merged.meta?.kind, 'purchase');
  assert.equal(merged.flag, undefined);

  const other = ledger([['manual', createOp(tx('!', {}, '40.00'))], ['hold', createOp(hold)]]);
  other.apply('m', mergeOp('manual', 'hold'), { check: true, pending: true });
  const kept = other.get('manual')!.entry as TransactionEntry;
  assert.equal(kept.flag, '!', 'a draft absorbing a hold stays a draft');
  assert.equal(kept.meta?.kind, 'auth_hold');

  const confirmed = ledger([['hold', createOp({ ...hold, flag: undefined })], ['settled', createOp(settled)]]);
  assert.equal(code(() => confirmed.apply('m', mergeOp('hold', 'settled'), { check: true, pending: true })), 'invariant');
});

test('client checks: grammar, open accounts, currencies and balance', () => {
  const state = ledger([]);
  const check = (entry: TransactionEntry) => code(() => state.apply(`t${Math.random()}`, createOp(entry), { check: true, pending: true }));
  assert.equal(check(tx('*')), 'ok');
  const bad = (postings: [string, string][], extra: Partial<TransactionEntry> = {}) => check(transaction({
    date: '2026-01-05', narration: 'x', ...extra, postings: postings.map(([account, number]) => posting(account, number, 'SGD')),
  }));
  assert.equal(bad([['Assets:Cash', '-1'], ['Expenses:Coffee', '1.01']]), 'invariant', 'unbalanced');
  assert.equal(bad([['Assets:Cash', '-1'], ['Expenses:Nope', '1']]), 'invariant', 'not open');
  assert.equal(bad([['Assets:cash', '-1'], ['Expenses:Coffee', '1']]), 'invariant', 'grammar');
  assert.equal(bad([['Assets:Cash', '0']]), 'invariant', 'one posting');
  assert.equal(bad([['Assets:Cash', '-1'], ['Expenses:Coffee', '1']], { tags: ['a b'] }), 'invariant', 'tag grammar');
  assert.equal(bad([['Assets:Cash', '-1'], ['Expenses:Coffee', '1']], { meta: { x: 'y' } }), 'invariant', 'one-letter key');
  assert.equal(bad([['Assets:Cash', '-1'], ['Expenses:Coffee', '1']], { narration: 'a\nb' }), 'invariant', 'control character');
  // Postings at a price weigh in the price currency.
  assert.equal(check(transaction({ date: '2026-01-05', narration: 'fx', postings: [
    { account: 'Assets:Cash', units: { number: '-10', currency: 'SGD' } },
    { account: 'Expenses:Coffee', units: { number: '7.40', currency: 'USD' }, price: { number: '1.3513513', currency: 'SGD' } },
  ] })), 'invariant');
  assert.equal(check(transaction({ date: '2026-01-05', narration: 'fx', postings: [
    { account: 'Assets:Cash', units: { number: '-10.00', currency: 'SGD' } },
    { account: 'Expenses:Coffee', units: { number: '8', currency: 'USD' }, price: { number: '1.25', currency: 'SGD' } },
  ] })), 'ok');
});

test('withOpens opens each missing account once, before the op that needs it', () => {
  const state = ledger([]);
  const ops = withOpens(state, [createOp(transaction({ date: '2026-01-01', narration: 'x', postings: [
    posting('Assets:Bank', '-1', 'SGD'), posting('Expenses:Coffee', '1', 'SGD')] })),
  createOp(budgetEntry('2026-01-01', 'Expenses:Fun', 'monthly', { number: '5', currency: 'SGD' })),
  createOp(transaction({ date: '2026-01-01', narration: 'y', postings: [posting('Assets:Bank', '-1', 'SGD'), posting('Expenses:Fun', '1', 'SGD')] }))]);
  assert.deepEqual(ops.map((op) => (op.op === 'create' ? (op.entry.type === 'open' ? `open ${op.entry.account}` : op.entry.type) : op.op)),
    ['open Assets:Bank', 'transaction', 'open Expenses:Fun', 'budget', 'transaction']);
});

test('replay drops a pending open made redundant by a pull and marks dependents of a failed op as conflicts', () => {
  const synced = [...opens.map((body, index) => ({ opId: `open-${index}`, body })), { opId: 'v', body: createOp(email()) }, { opId: 'v2', body: voidOp('v') }];
  const pending = [
    { opId: 'p-open', body: createOp(openEntry('Expenses:Coffee')) },
    { opId: 'p-amend', body: amendOp('v', tx('*')) },
    { opId: 'p-tx', body: createOp(tx('*')) },
    { opId: 'p-bad', body: { op: 'void' } },
  ];
  const { outcomes } = replay(synced, pending);
  assert.deepEqual(Object.fromEntries(outcomes), {
    'p-open': { kind: 'redundant' },
    'p-amend': { kind: 'conflict', code: 'merged', reason: 'target v was voided' },
    'p-tx': { kind: 'applied' },
    'p-bad': { kind: 'conflict', code: 'schema', reason: 'void is missing target' },
  });
});

test('budget rollups cover an account and its descendants per period, split by confirmed and pending', () => {
  assert.deepEqual(periodBounds('weekly', '2026-12-10'), { start: '2026-12-07', end: '2026-12-13' });
  assert.deepEqual(periodBounds('monthly', '2026-02-10'), { start: '2026-02-01', end: '2026-02-28' });
  assert.deepEqual(periodBounds('quarterly', '2026-12-10'), { start: '2026-10-01', end: '2026-12-31' });
  assert.deepEqual(periodBounds('yearly', '2026-12-10'), { start: '2026-01-01', end: '2026-12-31' });
  const budgets: Budget[] = [
    { id: 'b1', entry: budgetEntry('2026-01-01', 'Expenses:Food', 'monthly', { number: '300', currency: 'SGD' }) },
    { id: 'b2', entry: budgetEntry('2026-12-01', 'Expenses:Food', 'monthly', { number: '400', currency: 'SGD' }) },
    { id: 'b3', entry: budgetEntry('2027-01-01', 'Expenses:Coffee', 'monthly', { number: '50', currency: 'SGD' }) },
  ];
  const line = (account: string, date: string, number: string, flag = '*', currency = 'SGD'): BudgetPosting => ({ account, date, number, currency, flag });
  const postings = [
    line('Expenses:Food', '2026-12-01', '10.00'),
    line('Expenses:Food:Dining', '2026-12-09', '25.50'),
    line('Expenses:Food:Dining', '2026-12-10', '4.50', '!'),
    line('Expenses:Food:Dining', '2026-12-10', '-5.00'),
    line('Expenses:Foodie', '2026-12-10', '99.00'),
    line('Expenses:Food', '2026-11-30', '99.00'),
    line('Expenses:Food', '2026-12-05', '99.00', '*', 'USD'),
  ];
  const [food] = rollup(budgets, postings, '2026-12-10');
  assert.equal(food.id, 'b2', 'the latest budget in effect wins');
  assert.equal(formatDecimal(food.confirmed), '30.5');
  assert.equal(formatDecimal(food.pending), '4.5');
  assert.equal(formatDecimal(remaining(food)), '365');
  assert.equal(rollup(budgets, postings, '2026-12-10').length, 1, 'a budget that starts later is not in effect yet');
});
