// The client's half of the shared fixture: crates/peanut-core/tests/client_checks.rs runs
// the same cases through the core, so the two sets of rules cannot drift apart unnoticed.
// TODO(M2-merge): add cases for flags, tags, links, metadata and budgets once the
// integration branch's core reads format 2 entries.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { LedgerState } from '../src/ledger/state.ts';
import { OpError, createOp, readEntry } from '../src/ops.ts';

interface Case {
  name: string;
  history: unknown[];
  entry: unknown;
  core: string;
  client: string;
  gap?: string;
}

const fixture = JSON.parse(fs.readFileSync(new URL('../../../crates/peanut-core/fixtures/client-checks.json', import.meta.url), 'utf8')) as { cases: Case[] };

test('the client checks agree with the core on the shared fixture', () => {
  assert.ok(fixture.cases.length >= 20);
  for (const { name, history, entry, core, client, gap } of fixture.cases) {
    if (!gap) assert.equal(client, core, `${name}: only a documented gap may differ`);
    const state = new LedgerState();
    history.forEach((body, index) => state.apply(`h${index}`, createOp(readEntry(body)), { check: true, pending: false }));
    let outcome = 'ok';
    try {
      state.apply('case', createOp(readEntry(entry)), { check: true, pending: true });
    } catch (error) {
      assert.ok(error instanceof OpError, `${name}: ${String(error)}`);
      outcome = error.code === 'schema' ? 'invariant' : error.code;
    }
    assert.equal(outcome, client, name);
  }
});
