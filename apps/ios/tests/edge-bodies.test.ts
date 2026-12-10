// Every kind of op body the edge stores and serves, made by the real core (the WASM build
// the Worker runs) the way the ledger Durable Object makes them (services/edge/src/ledger-do.ts):
// email drafts from `email.parse`, emails and device pushes through the matcher
// (`ledger.apply` with `match`), the automatic merges it commits after them, hinted drafts,
// and the activity feed's undo bodies. The client must read each body exactly as served,
// apply it in order, and materialize the same rows and merges as the core.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { createCore } from '@peanut/core-wasm';
import { materialize } from '../src/ledger/rows.ts';
import { LedgerState } from '../src/ledger/state.ts';
import { readOp } from '../src/ops.ts';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Status = 'active' | 'voided' | 'merged';
interface Row {
  id: string; type: string; date: string; flag: string | null; payee: string | null; narration: string | null;
  meta: string | null; links: string | null; tags: string | null; status: Status;
}
interface Applied {
  body: Json; directives: Row[]; status_changes: { id: string; status: Status }[];
  alias_changes: { pattern: string; alias: { payee: string; account: string | null } | null }[];
}
interface Matched extends Applied {
  match?: { outcome: 'create' | 'merge' | 'create_with_hint'; possible_duplicate_of?: string[] };
  merge?: Applied & { op_id: string };
}
interface Entry {
  flag?: string; payee?: string; meta?: Record<string, string>;
  postings: { account: string; units: { number: string; currency: string } }[];
}

const require = createRequire(import.meta.url);
const core = createCore(new WebAssembly.Module(readFileSync(require.resolve('@peanut/core-wasm/peanut_core.wasm'))));
const fixtures = new URL('../../../crates/peanut-core/templates/fixtures/example-bank/', import.meta.url);
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`${name}.expected.json`, fixtures), 'utf8')) as {
  lookups: Json; result: { op_body: Json };
};
const lookups = fixture('purchase').lookups;

// A bank alert as the Worker hands it to the core, parsed by the core's own template.
function alert(kind: string, merchant: string, amount: string, date: string): Json {
  const parsed = core.call<{ status: string; op_body?: Json }>('email.parse', {
    email: {
      from: 'alert@example-bank.test', to: ['ledger@example.test'], subject: 'Example Bank card alert', date: `${date}T01:30:00.000Z`,
      message_id: `<${randomUUID()}@example-bank.test>`, html: null, forwarded: false, headers: [],
      text: `Kind: ${kind}\nDate: ${date}\nMerchant: ${merchant}\nAmount: SGD ${amount}\nCard: ****4242\n`,
    },
    lookups,
  });
  assert.equal(parsed.status, 'parsed');
  return parsed.op_body!;
}

const transaction = (date: string, payee: string, amount: string, account: string, flag?: '!') => ({
  op: 'create', entry: {
    type: 'transaction', date, ...(flag ? { flag } : {}), payee, narration: payee,
    postings: [
      { account: 'Liabilities:Card', units: { number: `-${amount}`, currency: 'SGD' } },
      { account, units: { number: amount, currency: 'SGD' } },
    ],
  },
});

// The ledger Durable Object's commit path, and the client following it op by op.
class Edge {
  readonly ops: { op_id: string; body: Json }[] = [];
  private readonly rows = new Map<string, Row>();
  private readonly aliases = new Map<string, { payee: string; account: string | null }>();
  readonly client = new LedgerState();

  // A device push (`source: 'device'`) or an ingested email (`source: 'email'`).
  submit(body: Json, source: 'device' | 'email' = 'device'): Matched & { op_id: string } {
    const op_id = randomUUID();
    const result = core.call<Matched>('ledger.apply', {
      ops: this.ops, op: { op_id, body },
      match: {
        source, settings: { auto_merge: true }, merge_op_id: randomUUID(),
        merchant_aliases: [...this.aliases].map(([pattern, alias]) => ({ pattern, ...alias })),
      },
    });
    this.store(op_id, result);
    if (result.merge) this.store(result.merge.op_id, result.merge);
    return { ...result, op_id };
  }

  private store(opId: string, applied: Applied): void {
    this.ops.push({ op_id: opId, body: applied.body });
    for (const row of applied.directives) this.rows.set(row.id, row);
    for (const { id, status } of applied.status_changes) this.rows.set(id, { ...this.rows.get(id)!, status });
    for (const { pattern, alias } of applied.alias_changes) {
      if (alias) this.aliases.set(pattern, alias);
      else this.aliases.delete(pattern);
    }
    // The client reads the body as pull serves it and loses nothing but an open's empty
    // currency list. (The op log keeps the served body itself; this is only its reading.)
    const op = readOp(applied.body);
    assert.deepEqual(op, withoutEmptyCurrencies(applied.body), `${opId}: the client reads the served body as it is`);
    this.client.apply(opId, op, { check: true, pending: false });
    this.agree();
  }

  private agree(): void {
    for (const [id, expected] of this.rows) {
      const { row } = materialize(this.client, this.client.get(id)!);
      const fields = (item: Row) => ({
        ...item, meta: JSON.parse(item.meta ?? 'null'), links: JSON.parse(item.links ?? 'null'), tags: JSON.parse(item.tags ?? 'null'),
      });
      const { entry: _, pending: __, ...mine } = row;
      assert.deepEqual(fields(mine as Row), fields(expected), `${id}: the client's row matches the core's`);
    }
    const summary = core.call<{ merges: { merge_op: string; keep: string; absorb: string; auto: boolean; undoable: boolean }[] }>(
      'ledger.state_summary', { ops: this.ops });
    assert.deepEqual(
      this.client.merges().filter((record) => !record.undone)
        .map((record) => ({ merge_op: record.opId, keep: record.keep, absorb: record.absorb, auto: record.auto, undoable: this.client.undoable(record) })),
      summary.merges,
      'the client lists the same merges in effect, with the same Undo',
    );
  }

  entry(id: string): Entry {
    const directive = this.client.get(id)!;
    return directive.entry as unknown as Entry;
  }
}

function withoutEmptyCurrencies(body: Json): Json {
  const { entry } = body as { entry?: { type?: string; currencies?: unknown[] } };
  if (entry?.type !== 'open' || entry.currencies?.length) return body;
  const { currencies: _, ...rest } = entry;
  return { ...(body as Record<string, Json>), entry: rest as Json };
}

// ledger-do.ts recordCategorization: the amend that puts a categorized email back.
function categorizationUndo(opId: string, body: Json): Json {
  const entry = (body as unknown as { entry: Entry }).entry;
  const [source, counter] = entry.postings;
  return {
    op: 'amend', target: opId,
    entry: { ...entry, payee: entry.meta?.bank_merchant || entry.payee, postings: [source, { ...counter, account: 'Expenses:Uncategorized' }] },
  } as unknown as Json;
}

test('the client reads and applies every body the merged edge emits, and agrees with the core', () => {
  const edge = new Edge();
  for (const account of ['Liabilities:Card', 'Expenses:Uncategorized', 'Expenses:Shopping', 'Expenses:Fuel', 'Expenses:Groceries']) {
    edge.submit({ op: 'create', entry: { type: 'open', date: '2026-01-01', account } });
  }

  // A manual draft, then its card alert: an automatic merge that leaves the draft a draft.
  const lunch = edge.submit(transaction('2026-12-09', 'Fictional Mart', '1234.50', 'Expenses:Shopping', '!'));
  const purchase = edge.submit(alert('purchase', 'Fictional Mart', '1,234.50', '2026-12-09'), 'email');
  assert.equal(purchase.match?.outcome, 'merge');
  assert.deepEqual(purchase.merge?.body, { op: 'merge', keep: lunch.op_id, absorb: purchase.op_id, auto: true });
  assert.equal(edge.entry(lunch.op_id).flag, '!', 'an automatic merge never confirms');
  assert.equal(edge.entry(lunch.op_id).meta?.auto_merged, 'true');

  // Activity's Undo for it (ledger-do.ts recordAutoMerge), pushed as served.
  edge.submit({ op: 'unmerge', merge_op: purchase.merge!.op_id });

  // A confirmed manual entry that only might be the alert: the server stores it as a hinted draft.
  const shop = edge.submit(transaction('2026-12-09', 'Weekly shop', '1234.50', 'Expenses:Groceries'));
  assert.equal(shop.match?.outcome, 'create_with_hint');
  assert.equal(edge.entry(shop.op_id).flag, '!');
  assert.equal(edge.entry(shop.op_id).meta?.possible_duplicate_of, purchase.op_id);
  edge.submit({ op: 'dismiss_duplicate', target: shop.op_id });

  // A second copy of the alert (a manual Gmail forward) is hinted with the first, and with the draft.
  const forward = edge.submit(fixture('gmail-forward').result.op_body, 'email');
  assert.equal(forward.match?.outcome, 'create_with_hint');
  assert.match(edge.entry(forward.op_id).meta?.possible_duplicate_of ?? '', new RegExp(purchase.op_id));

  // A hold, the manual entry it merges into automatically (keep becomes a draft hold), and
  // the settled alert, which the learned alias lets the matcher settle into it.
  const hold = edge.submit(alert('auth_hold', 'Fictional Fuel & Goods', '150.00', '2026-12-09'), 'email');
  const fuel = edge.submit(transaction('2026-12-09', 'Fictional Fuel', '150.00', 'Expenses:Fuel', '!'));
  assert.deepEqual(fuel.merge?.body, { op: 'merge', keep: fuel.op_id, absorb: hold.op_id, auto: true });
  assert.equal(edge.entry(fuel.op_id).meta?.kind, 'auth_hold');
  const settled = edge.submit(alert('purchase', 'Fictional Fuel & Goods', '162.40', '2026-12-10'), 'email');
  assert.deepEqual(settled.merge?.body, { op: 'merge', keep: fuel.op_id, absorb: settled.op_id, auto: true });
  assert.equal(edge.entry(fuel.op_id).postings[1].units.number, '162.40');
  assert.equal(edge.entry(fuel.op_id).flag, '!');

  // A categorized refund alert, and Activity's Undo for its category.
  const refund = edge.submit(fixture('refund').result.op_body, 'email');
  edge.submit(categorizationUndo(refund.op_id, refund.body));
  assert.equal(edge.entry(refund.op_id).postings[1].account, 'Expenses:Uncategorized');

  // The user confirms the auto-merged hold: only now is it confirmed.
  const confirmed = { ...edge.entry(fuel.op_id), flag: undefined } as unknown as Record<string, Json>;
  delete confirmed.flag;
  edge.submit({ op: 'amend', target: fuel.op_id, entry: confirmed } as Json);
  assert.equal(edge.entry(fuel.op_id).flag, undefined);
});
