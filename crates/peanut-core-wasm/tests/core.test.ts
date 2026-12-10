import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

import { CoreError, createCore } from "@peanut/core-wasm";

const require = createRequire(import.meta.url);
const bytes = new Uint8Array(readFileSync(require.resolve("@peanut/core-wasm/peanut_core.wasm")));
const core = createCore(new WebAssembly.Module(bytes));

test("calls the v1 WASM functions and replays canonical output", () => {
  const version = core.call<{ core: string; format: number }>("version", null);
  assert.match(version.core, /^\d+\.\d+\.\d+$/);
  assert.equal(version.format, 1);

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
    body: { ...coffee.body, booking: "STRICT", currencies: [] },
    directives: [{
      id: coffee.op_id, type: "open", date: "2026-01-01", flag: null, payee: null,
      narration: null, meta: null, links: null, tags: null, status: "active",
    }],
    postings: [],
    status_changes: [],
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
  const applied = core.call<{ body: typeof op.body; postings: object[] }>("ledger.apply", { ops, op });
  assert.deepEqual(applied.body, op.body);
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
