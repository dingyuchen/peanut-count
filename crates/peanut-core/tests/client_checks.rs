//! Runs the shared fixture of ledger rules that the iOS client checks locally
//! (`fixtures/client-checks.json`) through the core. `apps/ios/tests/client-checks.test.ts`
//! runs the same fixture through the client's TypeScript checks.

use peanut_core::ledger::{Entry, Ledger, Record};
use serde_json::Value;

#[test]
fn client_check_fixture_matches_the_core() {
    let text = include_str!("../fixtures/client-checks.json");
    let fixture: Value = serde_json::from_str(text).unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    assert!(cases.len() >= 20);
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let mut records = Vec::new();
        for (index, entry) in case["history"].as_array().unwrap().iter().enumerate() {
            let entry: Entry = serde_json::from_value(entry.clone()).unwrap();
            records.push(Record {
                id: format!("h{index}"),
                entry,
            });
        }
        Ledger::build(records.clone())
            .unwrap_or_else(|error| panic!("{name}: history is invalid: {error:#}"));
        let outcome = match serde_json::from_value::<Entry>(case["entry"].clone()) {
            Err(_) => "invariant",
            Ok(entry) => {
                records.push(Record {
                    id: "case".into(),
                    entry,
                });
                if Ledger::build(records).is_ok() {
                    "ok"
                } else {
                    "invariant"
                }
            }
        };
        assert_eq!(outcome, case["core"].as_str().unwrap(), "{name}");
    }
}
