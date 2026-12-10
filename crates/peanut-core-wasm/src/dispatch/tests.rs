use serde_json::{Value, json};

use super::call;

fn invoke(name: &str, input: Value) -> Value {
    let input = serde_json::to_vec(&input).unwrap();
    serde_json::from_slice(&call(name.as_bytes(), &input)).unwrap()
}

fn open(id: &str, account: &str) -> Value {
    json!({
        "op_id": id,
        "body": {"type": "open", "date": "2026-01-01", "account": account, "booking": "FIFO"},
    })
}

fn buy(id: &str, date: &str, cost: &str, cash: &str) -> Value {
    json!({
        "op_id": id,
        "body": {
            "type": "transaction", "date": date, "narration": "Buy", "postings": [
                {
                    "account": "Assets:Brokerage", "units": {"number": "2", "currency": "ACME"},
                    "cost": {"number": cost, "currency": "USD"},
                },
                {"account": "Assets:Cash", "units": {"number": cash, "currency": "USD"}},
            ],
        },
    })
}

#[test]
fn apply_returns_booked_sale_and_reversal_rows() {
    let mut ops = vec![
        open("brokerage", "Assets:Brokerage"),
        open("cash", "Assets:Cash"),
        open("gains", "Income:Gains"),
        buy("first", "2026-01-02", "10", "-20"),
        buy("second", "2026-01-02", "12", "-24"),
    ];
    let sale = invoke(
        "ledger.apply",
        json!({
            "ops": ops,
            "op": {
                "op_id": "sale",
                "body": {
                    "type": "transaction", "date": "2026-01-04", "payee": "Broker",
                    "narration": "Sell", "postings": [
                        {
                            "account": "Assets:Brokerage",
                            "units": {"number": "-3", "currency": "ACME"},
                            "sell": true, "price": {"number": "15", "currency": "USD"},
                        },
                        {"account": "Assets:Cash", "units": {"number": "45", "currency": "USD"}},
                        {"account": "Income:Gains", "units": {"number": "-13", "currency": "USD"}},
                    ],
                },
            },
        }),
    );
    assert_eq!(
        sale["ok"]["directives"],
        json!([{
            "id": "sale", "type": "transaction", "date": "2026-01-04", "flag": "*",
            "payee": "Broker", "narration": "Sell", "meta": null, "links": null, "tags": null,
            "status": "active",
        }]),
    );
    assert_eq!(
        sale["ok"]["postings"][0],
        json!({
            "directive_id": "sale", "idx": 0, "account": "Assets:Brokerage",
            "units_num": "-2", "units_ccy": "ACME", "cost_num": "10", "cost_ccy": "USD",
            "price_num": "15", "price_ccy": "USD",
        }),
    );
    assert_eq!(sale["ok"]["postings"].as_array().unwrap().len(), 4);
    assert_eq!(sale["ok"]["postings"][1]["units_num"], "-1");
    assert_eq!(sale["ok"]["postings"][1]["cost_num"], "12");
    let body = &sale["ok"]["body"];
    assert_eq!(body["op"], "create");
    assert_eq!(body["entry"]["postings"][0]["lot"], "lot-first-1");
    assert_eq!(body["entry"]["postings"][1]["lot"], "lot-second-1");
    assert!(body["entry"]["postings"][0].get("cost").is_none());
    assert_eq!(sale["ok"]["status_changes"], json!([]));
    assert_eq!(sale["ok"]["alias_changes"], json!([]));
    ops.push(json!({"op_id": "sale", "body": body}));

    let reversal = json!({
        "op_id": "reversal",
        "body": {"type": "reverse", "date": "2026-01-05", "target": "sale"},
    });
    let applied = invoke("ledger.apply", json!({"ops": ops, "op": reversal}));
    assert_eq!(
        applied["ok"]["body"],
        json!({"op": "create", "entry": reversal["body"]}),
    );
    assert_eq!(applied["ok"]["directives"][0]["type"], "reverse");
    assert_eq!(applied["ok"]["directives"][0]["flag"], "*");
    assert_eq!(applied["ok"]["directives"][0]["payee"], "Broker");
    assert_eq!(
        applied["ok"]["directives"][0]["narration"],
        "Reversal of sale"
    );
    assert_eq!(applied["ok"]["postings"][0]["directive_id"], "reversal");
    assert_eq!(applied["ok"]["postings"][0]["units_num"], "2");
    assert_eq!(applied["ok"]["postings"][0]["cost_num"], "10");
    assert_eq!(applied["ok"]["status_changes"], json!([]));
    ops.push(reversal);
    assert_eq!(
        invoke("ledger.check", json!({"ops": ops})),
        json!({"ok": {"ok": true}}),
    );
    let export = invoke("ledger.export", json!({"ops": ops}));
    let text = export["ok"]["beancount"].as_str().unwrap();
    assert!(text.contains("2026-01-05 * \"Broker\" \"Reversal of sale\"\n"));
    assert!(
        text.contains(
            "  Assets:Brokerage  2 ACME {10 USD, 2026-01-02, \"lot-first-1\"} @ 15 USD\n"
        )
    );
}

#[test]
fn returns_schema_and_invariant_errors() {
    let response: Value = serde_json::from_slice(&call(b"version", b"{")).unwrap();
    assert_eq!(response["err"]["code"], "schema");
    let response = invoke("ledger.check", json!({"ops": [{"op_id": "missing-body"}]}));
    assert_eq!(response["err"]["code"], "schema");

    let op = open("cash", "Assets:Cash");
    let response = invoke("ledger.apply", json!({"ops": [op], "op": op}));
    assert_eq!(response["err"]["code"], "invariant");
    let response = invoke(
        "ledger.apply",
        json!({"ops": [], "op": open("bad", "Assets:bad")}),
    );
    assert_eq!(response["err"]["code"], "invariant");
    assert!(
        response["err"]["message"]
            .as_str()
            .unwrap()
            .contains("invalid Beancount account")
    );
}

#[test]
fn version_reports_the_v2_format() {
    assert_eq!(
        invoke("version", Value::Null),
        json!({"ok": {"core": peanut_core::VERSION, "format": 2}}),
    );
}

fn opened(account: &str) -> Value {
    json!({
        "op_id": format!("open-{account}"),
        "body": {"op": "create", "entry": {"type": "open", "date": "2026-01-01", "account": account}},
    })
}

fn card(id: &str, flag: &str, payee: &str, amount: &str, extra: Value) -> Value {
    let mut entry = json!({
        "type": "transaction", "date": "2026-01-05", "flag": flag, "payee": payee,
        "narration": "Coffee", "postings": [
            {"account": "Liabilities:Card", "units": {"number": format!("-{amount}"), "currency": "SGD"}},
            {"account": "Expenses:Coffee", "units": {"number": amount, "currency": "SGD"}},
        ],
    });
    for (key, value) in extra.as_object().unwrap() {
        entry[key] = value.clone();
    }
    json!({"op_id": id, "body": {"op": "create", "entry": entry}})
}

/// Applies `op` to `ops`, asserts success, and appends the canonical body.
fn push(ops: &mut Vec<Value>, op_id: &str, body: Value) -> Value {
    let response = invoke(
        "ledger.apply",
        json!({"ops": ops, "op": {"op_id": op_id, "body": body}}),
    );
    let ok = response["ok"].clone();
    assert!(!ok.is_null(), "{op_id}: {response}");
    ops.push(json!({"op_id": op_id, "body": ok["body"]}));
    ok
}

fn rejection(ops: &[Value], op_id: &str, body: Value) -> String {
    let response = invoke(
        "ledger.apply",
        json!({"ops": ops, "op": {"op_id": op_id, "body": body}}),
    );
    response["err"]["code"].as_str().unwrap().to_owned()
}

#[test]
fn v2_ops_report_status_changes_rows_and_aliases() {
    let mut ops = vec![opened("Liabilities:Card"), opened("Expenses:Coffee")];
    ops.push(card(
        "manual",
        "*",
        "Blue Bottle",
        "4.50",
        json!({"tags": ["coffee"]}),
    ));
    let email = card(
        "email",
        "!",
        "BLUE BOTTLE",
        "4.50",
        json!({"links": ["email-e1"], "meta": {"source": "email", "bank_merchant": "SQ *BLUE BOTTLE"}}),
    );
    let created = push(&mut ops, "email", email["body"].clone());
    assert_eq!(created["directives"][0]["flag"], "!");
    assert_eq!(created["directives"][0]["links"], r#"["email-e1"]"#);
    assert_eq!(
        created["directives"][0]["meta"],
        r#"{"bank_merchant":"SQ *BLUE BOTTLE","source":"email"}"#
    );

    let merge = json!({"op": "merge", "keep": "manual", "absorb": "email", "auto": true});
    let merged = push(&mut ops, "merge", merge.clone());
    assert_eq!(merged["body"], merge);
    assert_eq!(
        merged["status_changes"],
        json!([{"id": "email", "status": "merged"}])
    );
    assert_eq!(merged["directives"][0]["id"], "manual");
    assert_eq!(merged["directives"][0]["flag"], "*");
    assert_eq!(merged["directives"][0]["tags"], r#"["coffee"]"#);
    assert_eq!(merged["directives"][0]["links"], r#"["email-e1"]"#);
    assert_eq!(
        merged["directives"][0]["meta"],
        r#"{"auto_merged":"true","bank_merchant":"SQ *BLUE BOTTLE","source":"email"}"#
    );
    assert_eq!(merged["postings"].as_array().unwrap().len(), 2);
    assert_eq!(
        merged["alias_changes"],
        json!([{"pattern": "SQ *BLUE BOTTLE",
                "alias": {"payee": "Blue Bottle", "account": "Expenses:Coffee"}}]),
    );
    let summary = invoke("ledger.state_summary", json!({"ops": ops}));
    assert_eq!(
        summary["ok"],
        json!({
            "format": 2,
            "directives": {"active": 3, "voided": 0, "merged": 1},
            "aliases": [{"pattern": "SQ *BLUE BOTTLE", "payee": "Blue Bottle",
                         "account": "Expenses:Coffee", "merge_op": "merge"}],
            "merges": [{"merge_op": "merge", "keep": "manual", "absorb": "email",
                        "auto": true, "undoable": true}],
        }),
    );
    let export = invoke("ledger.export", json!({"ops": ops}));
    let text = export["ok"]["beancount"].as_str().unwrap();
    assert!(text.contains("2026-01-05 * \"Blue Bottle\" \"Coffee\" #coffee ^email-e1\n"));
    assert!(!text.contains("BLUE BOTTLE\" \"Coffee"));

    // Acting on the absorbed entry loses the race; unknown targets are stale.
    let void = json!({"op": "void", "target": "email"});
    assert_eq!(rejection(&ops, "void-email", void), "merged");
    let void = json!({"op": "void", "target": "nope"});
    assert_eq!(rejection(&ops, "void-nope", void), "stale_target");
    let void = json!({"op": "void", "target": "manual"});
    assert_eq!(rejection(&ops, "void-manual", void), "invariant");
    let amend = json!({"op": "amend", "target": "manual", "entry": {"type": "close",
                       "date": "2026-02-01", "account": "Expenses:Coffee"}});
    assert_eq!(rejection(&ops, "amend", amend), "schema");

    let undone = push(
        &mut ops,
        "unmerge",
        json!({"op": "unmerge", "merge_op": "merge"}),
    );
    assert_eq!(
        undone["status_changes"],
        json!([{"id": "email", "status": "active"}])
    );
    assert_eq!(undone["directives"][0]["meta"], Value::Null);
    assert_eq!(undone["directives"][0]["links"], Value::Null);
    assert_eq!(
        undone["alias_changes"],
        json!([{"pattern": "SQ *BLUE BOTTLE", "alias": null}]),
    );
    let again = json!({"op": "unmerge", "merge_op": "merge"});
    assert_eq!(rejection(&ops, "unmerge-again", again), "stale_target");

    // A v1 body (a bare entry) is a create, stored in canonical v2 form.
    let legacy = push(
        &mut ops,
        "legacy",
        card("x", "!", "Blue Bottle", "5.00", json!({}))["body"]["entry"].clone(),
    );
    assert_eq!(legacy["body"]["op"], "create");
    let amend = json!({"op": "amend", "target": "email",
                       "entry": card("x", "*", "Blue Bottle", "4.75", json!({}))["body"]["entry"]});
    let amended = push(&mut ops, "fix-email", amend);
    assert_eq!(amended["directives"][0]["id"], "email");
    assert_eq!(amended["directives"][0]["flag"], "*");
    assert_eq!(amended["postings"][1]["units_num"], "4.75");
    assert_eq!(amended["status_changes"], json!([]));

    let voided = push(&mut ops, "void", json!({"op": "void", "target": "legacy"}));
    assert_eq!(voided["directives"], json!([]));
    assert_eq!(voided["postings"], json!([]));
    assert_eq!(
        voided["status_changes"],
        json!([{"id": "legacy", "status": "voided"}])
    );
    let export = invoke("ledger.export", json!({"ops": ops}));
    assert!(!export["ok"]["beancount"].as_str().unwrap().contains("5.00"));
    assert_eq!(
        invoke("ledger.check", json!({"ops": ops})),
        json!({"ok": {"ok": true}})
    );
}

#[test]
fn apply_rejects_ops_that_would_make_the_ledger_unexportable() {
    let transfer = |number: &str| {
        json!({
            "type": "transaction", "date": "2026-01-02", "narration": "Transfer",
            "postings": [
                {"account": "Assets:Cash", "units": {"number": number, "currency": "USD"}},
                {"account": "Equity:Opening", "units": {"number": format!("-{number}"), "currency": "USD"}},
            ],
        })
    };
    let mut ops = vec![opened("Assets:Cash"), opened("Equity:Opening")];
    push(&mut ops, "big", transfer("1000000000000000000000000"));
    let response = invoke(
        "ledger.apply",
        json!({"ops": ops, "op": {"op_id": "tiny", "body": transfer("0.00000001")}}),
    );
    assert_eq!(response["err"]["code"], "invariant");
    assert!(
        response["err"]["message"]
            .as_str()
            .unwrap()
            .contains("decimal precision")
    );
    let export = invoke("ledger.export", json!({"ops": ops}));
    assert!(export["ok"]["beancount"].is_string(), "{export}");
}

#[test]
fn invalid_history_is_reported_against_its_op() {
    let ops = vec![
        opened("Assets:Cash"),
        json!({"op_id": "void", "body": {"op": "void", "target": "missing"}}),
    ];
    let response = invoke("ledger.check", json!({"ops": ops}));
    assert_eq!(response["err"]["code"], "invariant");
    assert!(
        response["err"]["message"]
            .as_str()
            .unwrap()
            .starts_with("op void: ")
    );
    let ops = vec![json!({"op_id": "bad", "body": {"op": "void"}})];
    let response = invoke("ledger.state_summary", json!({"ops": ops}));
    assert_eq!(response["err"]["code"], "schema");
}

#[test]
fn apply_with_match_returns_the_outcome_and_the_automatic_merge() {
    let mut ops = vec![
        opened("Liabilities:Card"),
        opened("Expenses:Coffee"),
        opened("Expenses:Uncategorized"),
    ];
    let email = card(
        "email-1",
        "!",
        "SQ *BLUE BOTTLE",
        "4.50",
        json!({"links": ["email-8f3a1c"], "meta": {"source": "email", "bank_merchant": "SQ *BLUE BOTTLE", "kind": "purchase"}}),
    );
    push(&mut ops, "email-1", email["body"].clone());
    let manual = card("manual-1", "*", "Blue Bottle", "4.50", json!({}));
    let matching = json!({"source": "device", "settings": {"auto_merge": true}, "merchant_aliases": [], "merge_op_id": "merge-1"});
    let response = invoke(
        "ledger.apply",
        json!({"ops": ops, "op": manual, "match": matching}),
    );
    let ok = &response["ok"];
    // The pushed create is stored as submitted (canonical: `*` is the default flag);
    // the merge follows it.
    let mut canonical = manual["body"].clone();
    canonical["entry"].as_object_mut().unwrap().remove("flag");
    assert_eq!(ok["body"], canonical, "{response}");
    assert_eq!(ok["match"]["outcome"], "merge");
    assert_eq!(ok["match"]["keep"], "manual-1");
    assert_eq!(ok["match"]["absorb"], "email-1");
    assert_eq!(ok["match"]["candidates"][0]["relation"], "absorb");
    let merge = &ok["merge"];
    assert_eq!(merge["op_id"], "merge-1");
    assert_eq!(
        merge["body"],
        json!({"op": "merge", "keep": "manual-1", "absorb": "email-1", "auto": true})
    );
    assert_eq!(
        merge["status_changes"],
        json!([{"id": "email-1", "status": "merged"}])
    );
    assert_eq!(
        merge["alias_changes"],
        json!([{"pattern": "SQ *BLUE BOTTLE", "alias": {"payee": "Blue Bottle", "account": "Expenses:Coffee"}}])
    );
    assert_eq!(merge["directives"][0]["id"], "manual-1");
    assert!(
        merge["directives"][0]["meta"]
            .as_str()
            .unwrap()
            .contains("\"auto_merged\":\"true\"")
    );

    // With auto-merge off, the create carries the hint instead and no merge follows.
    let matching =
        json!({"source": "device", "settings": {"auto_merge": false}, "merge_op_id": "merge-1"});
    let response = invoke(
        "ledger.apply",
        json!({"ops": ops, "op": manual, "match": matching}),
    );
    let ok = &response["ok"];
    assert_eq!(ok["match"]["outcome"], "create_with_hint");
    assert_eq!(ok["match"]["possible_duplicate_of"], json!(["email-1"]));
    assert_eq!(ok["body"]["entry"]["flag"], "!");
    assert_eq!(
        ok["body"]["entry"]["meta"],
        json!({"possible_duplicate_of": "email-1"})
    );
    assert!(ok.get("merge").is_none());

    // Without `match`, apply is unchanged.
    let response = invoke("ledger.apply", json!({"ops": ops, "op": manual}));
    assert!(response["ok"].get("match").is_none());
    assert_eq!(response["ok"]["body"], canonical);

    for matching in [
        json!({"source": "fax"}),
        json!({"source": "email", "settings": {"hint_threshold": 2}}),
        json!({"source": "email", "unknown": true}),
    ] {
        let response = invoke(
            "ledger.apply",
            json!({"ops": ops, "op": manual, "match": matching}),
        );
        assert_eq!(response["err"]["code"], "schema", "{matching}: {response}");
    }
}
