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
    assert_eq!(body["postings"][0]["lot"], "lot-first-1");
    assert_eq!(body["postings"][1]["lot"], "lot-second-1");
    assert!(body["postings"][0].get("cost").is_none());
    ops.push(json!({"op_id": "sale", "body": body}));

    let reversal = json!({
        "op_id": "reversal",
        "body": {"type": "reverse", "date": "2026-01-05", "target": "sale"},
    });
    let applied = invoke("ledger.apply", json!({"ops": ops, "op": reversal}));
    assert_eq!(applied["ok"]["body"], reversal["body"]);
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
fn version_reports_the_v1_format() {
    assert_eq!(
        invoke("version", Value::Null),
        json!({"ok": {"core": peanut_core::VERSION, "format": 1}}),
    );
}
