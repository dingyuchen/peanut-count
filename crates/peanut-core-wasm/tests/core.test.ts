import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

import { CoreError, createCore } from "@peanut/core-wasm";

const require = createRequire(import.meta.url);
const bytes = new Uint8Array(readFileSync(require.resolve("@peanut/core-wasm/peanut_core.wasm")));
const core = createCore(new WebAssembly.Module(bytes));

test("loads v1 bodies and replays their canonical v2 form", () => {
  const version = core.call<{ core: string; format: number }>("version", null);
  assert.match(version.core, /^\d+\.\d+\.\d+$/);
  assert.equal(version.format, 2);

  const cash = {
    op_id: "01900000-0000-7000-8000-000000000001",
    body: { type: "open", date: "2026-01-01", account: "Assets:Cash" },
  };
  const coffee = {
    op_id: "01900000-0000-7000-8000-000000000002",
    body: { ...cash.body, account: "Expenses:Coffee" },
  };
  const ops = [cash, coffee];
  const opened = core.call("ledger.apply", { ops: [cash], op: coffee });
  assert.deepEqual(opened, {
    body: { op: "create", entry: { ...coffee.body, booking: "STRICT", currencies: [] } },
    directives: [{
      id: coffee.op_id, type: "open", date: "2026-01-01", flag: null, payee: null,
      narration: null, meta: null, links: null, tags: null, status: "active",
    }],
    postings: [],
    status_changes: [],
    alias_changes: [],
  });

  const op = {
    op_id: "01900000-0000-7000-8000-000000000003",
    body: {
      type: "transaction", date: "2026-01-02", payee: "Café", narration: "Flat white",
      postings: [
        { account: "Assets:Cash", units: { number: "-5.25", currency: "SGD" } },
        { account: "Expenses:Coffee", units: { number: "5.25", currency: "SGD" } },
      ],
    },
  };
  const applied = core.call<{ body: { op: string; entry: unknown }; postings: object[] }>(
    "ledger.apply", { ops, op },
  );
  assert.deepEqual(applied.body, { op: "create", entry: op.body });
  assert.deepEqual(applied.postings, op.body.postings.map(({ account, units }, idx) => ({
    directive_id: op.op_id, idx, account, units_num: units.number, units_ccy: units.currency,
    cost_num: null, cost_ccy: null, price_num: null, price_ccy: null,
  })));

  const history = { ops: [...ops, { ...op, body: applied.body }] };
  assert.deepEqual(core.call("ledger.check", history), { ok: true });
  assert.deepEqual(core.call("ledger.export", history), {
    beancount: [
      '2026-01-01 open Assets:Cash "STRICT"',
      '2026-01-01 open Expenses:Coffee "STRICT"',
      '2026-01-02 * "Café" "Flat white"',
      "  Assets:Cash  -5.25 SGD",
      "  Expenses:Coffee  5.25 SGD",
      "",
      "",
    ].join("\n"),
  });
});

test("throws CoreError for malformed input and invariant failures", () => {
  assert.throws(
    () => core.call("ledger.check", { ops: [{}] }),
    (error) => error instanceof CoreError && error.code === "schema",
  );
  assert.throws(
    () => core.call("ledger.apply", {
      ops: [],
      op: { op_id: "bad", body: { type: "close", date: "2026-01-01", account: "Assets:Missing" } },
    }),
    (error) => error instanceof CoreError && error.code === "invariant" &&
      error.message.includes("account Assets:Missing is not open"),
  );
  assert.deepEqual(core.call("ledger.check", { ops: [] }), { ok: true });
});

interface Applied {
  body: unknown;
  directives: { id: string; flag: string | null; meta: string | null; links: string | null }[];
  postings: { directive_id: string; units_num: string }[];
  status_changes: { id: string; status: string }[];
  alias_changes: { pattern: string; alias: { payee: string; account: string | null } | null }[];
}

test("applies v2 merge, unmerge and void ops with status changes", () => {
  const ops: { op_id: string; body: unknown }[] = [];
  const apply = (op_id: string, body: unknown): Applied => {
    const applied = core.call<Applied>("ledger.apply", { ops, op: { op_id, body } });
    ops.push({ op_id, body: applied.body });
    return applied;
  };
  const card = (flag: string, payee: string, amount: string, extra: object) => ({
    op: "create",
    entry: {
      type: "transaction", date: "2026-01-05", flag, payee, narration: "Coffee", ...extra,
      postings: [
        { account: "Liabilities:Card", units: { number: `-${amount}`, currency: "SGD" } },
        { account: "Expenses:Coffee", units: { number: amount, currency: "SGD" } },
      ],
    },
  });
  for (const account of ["Liabilities:Card", "Expenses:Coffee"]) {
    apply(account, { op: "create", entry: { type: "open", date: "2026-01-01", account } });
  }
  apply("budget", {
    op: "create",
    entry: {
      type: "budget", date: "2026-01-01", account: "Expenses:Coffee", period: "monthly",
      amount: { number: "80", currency: "SGD" },
    },
  });
  apply("manual", card("*", "Blue Bottle", "4.50", {}));
  apply("email", card("!", "BLUE BOTTLE", "4.50", {
    links: ["email-e1"], meta: { source: "email", bank_merchant: "SQ *BLUE BOTTLE" },
  }));

  const merged = apply("merge", { op: "merge", keep: "manual", absorb: "email", auto: true });
  assert.deepEqual(merged.status_changes, [{ id: "email", status: "merged" }]);
  assert.equal(merged.directives[0].id, "manual");
  assert.equal(merged.directives[0].links, '["email-e1"]');
  assert.deepEqual(JSON.parse(merged.directives[0].meta ?? "null"), {
    auto_merged: "true", bank_merchant: "SQ *BLUE BOTTLE", source: "email",
  });
  assert.deepEqual(merged.alias_changes, [{
    pattern: "SQ *BLUE BOTTLE", alias: { payee: "Blue Bottle", account: "Expenses:Coffee" },
  }]);
  assert.deepEqual(core.call("ledger.state_summary", { ops }), {
    format: 2,
    directives: { active: 4, voided: 0, merged: 1 },
    aliases: [{
      pattern: "SQ *BLUE BOTTLE", payee: "Blue Bottle", account: "Expenses:Coffee", merge_op: "merge",
    }],
    merges: [{ merge_op: "merge", keep: "manual", absorb: "email", auto: true, undoable: true }],
  });
  assert.throws(
    () => core.call("ledger.apply", { ops, op: { op_id: "late", body: { op: "void", target: "email" } } }),
    (error) => error instanceof CoreError && error.code === "merged",
  );

  const undone = apply("unmerge", { op: "unmerge", merge_op: "merge" });
  assert.deepEqual(undone.status_changes, [{ id: "email", status: "active" }]);
  assert.deepEqual(undone.alias_changes, [{ pattern: "SQ *BLUE BOTTLE", alias: null }]);
  assert.equal(undone.directives[0].meta, null);

  const voided = apply("void", { op: "void", target: "email" });
  assert.deepEqual(voided, {
    body: { op: "void", target: "email" }, directives: [], postings: [],
    status_changes: [{ id: "email", status: "voided" }], alias_changes: [],
  });
  const { beancount } = core.call<{ beancount: string }>("ledger.export", { ops });
  assert.equal(beancount, [
    'option "operating_currency" "SGD"',
    "",
    '2026-01-01 open Liabilities:Card "STRICT"',
    '2026-01-01 open Expenses:Coffee "STRICT"',
    '2026-01-01 custom "budget" Expenses:Coffee "monthly" 80 SGD',
    '2026-01-05 * "Blue Bottle" "Coffee"',
    "  Liabilities:Card  -4.50 SGD",
    "  Expenses:Coffee  4.50 SGD",
    "",
    "",
  ].join("\n"));
});

test("rejects an op that would make the ledger unexportable", () => {
  const ops: { op_id: string; body: unknown }[] = ["Assets:Cash", "Equity:Opening"].map(
    (account) => ({
      op_id: account, body: { op: "create", entry: { type: "open", date: "2026-01-01", account } },
    }),
  );
  const transfer = (number: string) => ({
    type: "transaction", date: "2026-01-02", narration: "Transfer",
    postings: [
      { account: "Assets:Cash", units: { number, currency: "USD" } },
      { account: "Equity:Opening", units: { number: `-${number}`, currency: "USD" } },
    ],
  });
  const big = core.call<{ body: unknown }>("ledger.apply", {
    ops, op: { op_id: "big", body: transfer("1000000000000000000000000") },
  });
  ops.push({ op_id: "big", body: big.body });
  assert.throws(
    () => core.call("ledger.apply", { ops, op: { op_id: "tiny", body: transfer("0.00000001") } }),
    (error) => error instanceof CoreError && error.code === "invariant" &&
      error.message.includes("decimal precision"),
  );
  assert.equal(typeof core.call<{ beancount: string }>("ledger.export", { ops }).beancount, "string");
});
