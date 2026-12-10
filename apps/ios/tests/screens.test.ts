// The screens' logic that does not need React: the entry form and the review actions.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blankForm, entryOf, formOf, formProblems } from '../src/entryForm.ts';
import { LedgerState } from '../src/ledger/state.ts';
import { amendOp, createOp, mergeOp, openEntry, posting, transaction, voidOp } from '../src/ops.ts';
import { describeOp, mergePair, summarize } from '../src/present.ts';

test('the entry form round-trips a two-posting entry and keeps an email draft\'s provenance', () => {
  const form = blankForm({ amount: '12.30', payee: 'Grab', category: 'Expenses:Transport', source: 'Liabilities:Card', date: '2026-11-02' });
  assert.deepEqual(formProblems(form), {});
  const entry = entryOf(form, '*');
  assert.deepEqual(entry.postings.map((line) => `${line.account} ${line.units.number}`), ['Liabilities:Card -12.30', 'Expenses:Transport 12.30']);
  assert.equal(entry.flag, undefined, 'a confirmed entry omits the default flag');
  assert.deepEqual(formOf(entry), form);
  assert.equal(entryOf({ ...form, kind: 'income' }, '*').postings[0].units.number, '12.30');

  const draft = transaction({
    date: '2026-11-02', flag: '!', narration: 'Card alert', meta: { source: 'email', bank_merchant: 'GRAB*RIDE' }, links: ['^alert-1'],
    postings: [posting('Liabilities:Card', '-12.30', 'SGD'), posting('Expenses:Uncategorized', '12.30', 'SGD')],
  });
  const edited = entryOf({ ...formOf(draft)!, category: 'Expenses:Transport' }, '*', draft);
  assert.deepEqual([edited.narration, edited.meta, edited.links, edited.flag], ['Card alert', draft.meta, ['^alert-1'], undefined]);
});

test('the entry form explains what is wrong', () => {
  const problems = formProblems(blankForm({ amount: '-3', category: 'groceries', source: 'Expenses:Food', date: '2026-02-30', currency: 's' }));
  assert.deepEqual(Object.keys(problems).sort(), ['amount', 'category', 'currency', 'date', 'source']);
  assert.ok(formProblems(blankForm({ amount: '0' })).amount);
  assert.ok(formProblems(blankForm({ amount: '1', category: 'Assets:Cash' })).category);
  assert.equal(formOf(transaction({ date: '2026-01-01', narration: 'Split', postings: [
    posting('Assets:Cash', '-3', 'SGD'), posting('Expenses:A', '1', 'SGD'), posting('Expenses:B', '2', 'SGD'),
  ] })), null, 'three postings do not fit the form');
});

test('a full date outside the calendar is a form problem, not a crash', () => {
  for (const date of ['2026-13-01', '2026-00-10', '2026-01-32', '2026-02-29', '2026-04-31', '0000-01-01']) {
    assert.equal(formProblems(blankForm({ amount: '1', date })).date, 'Use YYYY-MM-DD.', date);
  }
  for (const date of ['2028-02-29', '2026-12-31', '0001-01-01']) assert.equal(formProblems(blankForm({ amount: '1', date })).date, undefined, date);
  // The form accepts exactly the dates the ledger accepts.
  for (const date of ['2026-13-01', '0000-01-01', '2028-02-29']) {
    const valid = formProblems(blankForm({ amount: '1', date })).date === undefined;
    const state = new LedgerState();
    state.apply('cash', createOp(openEntry('Assets:Cash')), { check: true, pending: false });
    state.apply('coffee', createOp(openEntry('Expenses:Uncategorized')), { check: true, pending: false });
    let accepted = true;
    try {
      state.apply('entry', createOp(entryOf(blankForm({ amount: '1', date }), '*')), { check: true, pending: true });
    } catch { accepted = false; }
    assert.equal(accepted, valid, date);
  }
});

test('Merge absorbs the email draft and keeps the other entry, whichever side is reviewed', () => {
  const state = new LedgerState();
  ['Assets:Cash', 'Liabilities:Card', 'Expenses:Coffee'].forEach((account, index) =>
    state.apply(`o${index}`, createOp(openEntry(account)), { check: true, pending: false }));
  const lines = [posting('Liabilities:Card', '-4.50', 'SGD'), posting('Expenses:Coffee', '4.50', 'SGD')];
  const manual = transaction({ date: '2026-11-02', payee: 'Blue Bottle', narration: 'Coffee', postings: lines });
  const email = transaction({ date: '2026-11-02', flag: '!', narration: 'Alert', meta: { source: 'email' }, postings: lines });
  state.apply('manual', createOp(manual), { check: true, pending: false });
  state.apply('email', createOp(email), { check: true, pending: false });
  assert.deepEqual(mergePair(state, { id: 'email', entry: email }, 'manual'), { keep: 'manual', absorb: 'email' });
  assert.deepEqual(mergePair(state, { id: 'manual', entry: manual }, 'email'), { keep: 'manual', absorb: 'email' });
  assert.equal(mergePair(state, { id: 'manual', entry: manual }, 'missing'), null);
  state.apply('void', voidOp('email'), { check: true, pending: false });
  assert.equal(mergePair(state, { id: 'manual', entry: manual }, 'email'), null, 'a voided entry cannot be merged');

  const title = (id: string) => (id === 'manual' ? 'Blue Bottle' : 'Alert');
  assert.equal(describeOp(mergeOp('manual', 'email'), title), 'Merge Alert into Blue Bottle');
  assert.equal(describeOp(amendOp('email', { ...email, flag: undefined }), title), 'Confirm Alert');
  assert.equal(describeOp({ op: 'nonsense' }, title), 'A change this app cannot read');
  assert.deepEqual(summarize('Blue Bottle', 'Coffee', [
    { account: 'Expenses:Coffee', number: '4.50', currency: 'SGD' }, { account: 'Liabilities:Card', number: '-4.50', currency: 'SGD' },
  ]), { title: 'Blue Bottle', category: 'Expenses:Coffee', source: 'Liabilities:Card', amount: '-4.50', currency: 'SGD' });
});
