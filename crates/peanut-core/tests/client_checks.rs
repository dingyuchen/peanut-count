//! Runs the shared fixture of rules that the iOS client checks locally
//! (`fixtures/client-checks.json`) through the core. `apps/ios/tests/client-checks.test.ts`
//! runs the same fixture through the client's TypeScript port.

use peanut_core::ops::{LedgerState, Op};
use serde_json::Value;

fn outcome(case: &Value) -> String {
    let name = case["name"].as_str().unwrap();
    let history = case["history"].as_array().unwrap().iter().map(|item| {
        let id = item[0].as_str().unwrap().to_string();
        let op = Op::from_body(item[1].clone())
            .unwrap_or_else(|error| panic!("{name}: history op {id} is invalid: {error}"));
        (id, op)
    });
    let mut state = LedgerState::replay(history)
        .unwrap_or_else(|error| panic!("{name}: history is invalid: {error}"));
    state
        .ledger()
        .unwrap_or_else(|error| panic!("{name}: history does not build: {error:#}"));
    match Op::from_body(case["op"].clone()).and_then(|op| state.commit("case", op)) {
        Ok(_) => "ok".into(),
        Err(error) => error.code.as_str().into(),
    }
}

#[test]
fn client_check_fixture_matches_the_core() {
    let fixture: Value =
        serde_json::from_str(include_str!("../fixtures/client-checks.json")).unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    assert!(cases.len() >= 50);
    let mismatches: Vec<String> = cases
        .iter()
        .filter_map(|case| {
            let actual = outcome(case);
            let expected = case["core"].as_str().unwrap();
            (actual != expected)
                .then(|| format!("{}: core says {actual}, fixture {expected}", case["name"]))
        })
        .collect();
    assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
    for case in cases {
        if case.get("gap").is_none() {
            assert_eq!(
                case["client"], case["core"],
                "{}: only a gap may differ",
                case["name"]
            );
        }
    }
}
