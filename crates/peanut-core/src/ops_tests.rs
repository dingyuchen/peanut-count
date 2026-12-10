use serde_json::{Value, json};

use crate::{
    ledger::{Entry, Flag, Ledger},
    ops::{Alias, ErrorCode, LedgerState, Op, OpError, Status},
    test_support::{bean_check, check_export},
};

fn op(body: Value) -> Op {
    Op::from_body(body).unwrap()
}

fn create(entry: Value) -> Value {
    json!({ "op": "create", "entry": entry })
}

fn open(account: &str) -> Value {
    create(json!({
        "type": "open", "date": "2026-01-01", "account": account, "currencies": ["SGD"]
    }))
}

fn posting(account: &str, number: &str) -> Value {
    json!({ "account": account, "units": { "number": number, "currency": "SGD" } })
}

/// A card purchase: the card posting first, then the counter-account.
fn spend(flag: &str, payee: &str, amount: &str, counter: &str, extra: Value) -> Value {
    let mut entry = json!({
        "type": "transaction", "date": "2026-01-05", "flag": flag, "payee": payee,
        "narration": "Coffee",
        "postings": [
            posting("Liabilities:Card", &format!("-{amount}")),
            posting(counter, amount),
        ],
    });
    for (key, value) in extra.as_object().unwrap() {
        entry[key] = value.clone();
    }
    entry
}

fn manual(flag: &str, amount: &str, extra: Value) -> Value {
    spend(flag, "Blue Bottle", amount, "Expenses:Coffee", extra)
}

fn email(amount: &str, fingerprint: &str, kind: &str) -> Value {
    spend(
        "!",
        "BLUE BOTTLE",
        amount,
        "Expenses:Uncategorized",
        json!({
            "links": [format!("email-{fingerprint}")],
            "meta": {
                "source": "email", "bank_merchant": "SQ *BLUE BOTTLE",
                "email_fingerprint": fingerprint, "card_last4": "4242", "kind": kind,
            },
        }),
    )
}

fn budget(account: &str, number: &str) -> Value {
    json!({
        "type": "budget", "date": "2026-01-01", "account": account,
        "period": "monthly", "amount": {"number": number, "currency": "SGD"},
    })
}

fn unmerge(merge_op: &str) -> Value {
    json!({ "op": "unmerge", "merge_op": merge_op })
}

fn state(ops: &[(&str, Value)]) -> LedgerState {
    let mut state = LedgerState::default();
    for (id, body) in ops {
        state
            .commit(id, op(body.clone()))
            .unwrap_or_else(|error| panic!("{id}: {error}"));
    }
    state
}

fn base() -> Vec<(&'static str, Value)> {
    vec![
        ("open-card", open("Liabilities:Card")),
        ("open-coffee", open("Expenses:Coffee")),
        ("open-uncategorized", open("Expenses:Uncategorized")),
        ("open-bank", open("Assets:Bank")),
    ]
}

/// One directive in each target state the op rules distinguish.
fn fixture_ops() -> Vec<(&'static str, Value)> {
    let mut ops = base();
    ops.extend([
        ("confirmed", create(manual("*", "4.50", json!({})))),
        ("draft", create(manual("!", "4.50", json!({})))),
        ("email", create(email("4.50", "e1", "purchase"))),
        (
            "hinted",
            create(manual(
                "!",
                "4.50",
                json!({"meta": {"possible_duplicate_of": "email"}}),
            )),
        ),
        ("voided", create(manual("!", "3.00", json!({})))),
        ("void-op", json!({"op": "void", "target": "voided"})),
        ("keeper", create(manual("*", "6.00", json!({})))),
        ("merged", create(email("6.00", "e2", "purchase"))),
        (
            "merge-op",
            json!({"op": "merge", "keep": "keeper", "absorb": "merged"}),
        ),
        ("reversed", create(manual("*", "2.00", json!({})))),
        (
            "reversal",
            create(json!({"type": "reverse", "date": "2026-01-06", "target": "reversed"})),
        ),
        ("budget", create(budget("Expenses:Coffee", "80"))),
    ]);
    ops
}

/// Everything observable about a state: export, directives with statuses, materialized
/// rows, learned aliases and merges in effect.
fn snapshot(state: &LedgerState) -> Value {
    let ledger = state.ledger().unwrap();
    let directives: Vec<_> = state
        .directives()
        .map(|(id, entry, status)| json!({"id": id, "entry": entry, "status": status}))
        .collect();
    let rows: Vec<_> = state
        .records()
        .iter()
        .map(|record| {
            let (directive, postings) = ledger.materialize(&record.id).unwrap();
            json!({"directive": directive, "postings": postings})
        })
        .collect();
    json!({
        "export": ledger.export(),
        "directives": directives,
        "rows": rows,
        "aliases": state.learned_aliases(),
        "merges": state.merges(),
    })
}

/// `snapshot` without directive `id`, which must not be active.
fn snapshot_without(state: &LedgerState, id: &str) -> Value {
    let mut snapshot = snapshot(state);
    let directives = snapshot["directives"].as_array_mut().unwrap();
    directives.retain(|directive| directive["id"] != id);
    snapshot
}

fn outcome(state: &mut LedgerState, id: &str, body: Value) -> &'static str {
    let before = snapshot(state);
    match state.commit(id, op(body)) {
        Ok(_) => "ok",
        Err(error) => {
            assert_eq!(snapshot(state), before, "a rejected op changed the state");
            error.code.as_str()
        }
    }
}

#[test]
fn every_op_accepts_exactly_its_allowed_targets() {
    const TARGETS: [&str; 12] = [
        "missing",
        "confirmed",
        "draft",
        "email",
        "hinted",
        "voided",
        "merged",
        "open-coffee",
        "reversal",
        "reversed",
        "keeper",
        "budget",
    ];
    const OK: &str = "ok";
    const STALE: &str = "stale_target";
    const INV: &str = "invariant";
    const GONE: &str = "merged";
    // `reversed` is a `*` transaction with a reversal; `keeper` is the `*` keep of a merge.
    #[rustfmt::skip]
    let table: [(&str, [&str; 12]); 6] = [
        //               missing confirmed draft email hinted voided merged open reversal reversed keeper budget
        ("amend",        [STALE, INV, OK,  OK,  OK,  GONE, GONE, INV, INV, INV, INV, OK]),
        ("void",         [STALE, INV, OK,  OK,  OK,  GONE, GONE, INV, INV, INV, INV, OK]),
        ("dismiss",      [STALE, INV, INV, INV, OK,  GONE, GONE, INV, INV, INV, INV, INV]),
        ("merge-keep",   [STALE, OK,  OK,  OK,  OK,  GONE, GONE, INV, INV, INV, OK,  INV]),
        ("merge-absorb", [STALE, INV, INV, OK,  INV, GONE, GONE, INV, INV, INV, INV, INV]),
        ("reverse",      [STALE, OK,  INV, INV, INV, GONE, GONE, INV, INV, INV, OK,  INV]),
    ];
    let fixture = state(&fixture_ops());
    let mut failures = Vec::new();
    for (kind, expected) in table {
        for (target, expected) in TARGETS.into_iter().zip(expected) {
            let mut state = fixture.clone();
            let body = match kind {
                "amend" if target == "budget" => json!({
                    "op": "amend", "target": target, "entry": budget("Expenses:Coffee", "90")
                }),
                "amend" => json!({
                    "op": "amend", "target": target, "entry": manual("!", "5.00", json!({}))
                }),
                "void" => json!({"op": "void", "target": target}),
                "dismiss" => json!({"op": "dismiss_duplicate", "target": target}),
                "merge-keep" => {
                    let fresh = op(create(email("4.50", "fresh", "purchase")));
                    state.commit("fresh-email", fresh).unwrap();
                    json!({"op": "merge", "keep": target, "absorb": "fresh-email"})
                }
                "merge-absorb" => {
                    let fresh = op(create(manual("*", "4.50", json!({}))));
                    state.commit("fresh-keep", fresh).unwrap();
                    json!({"op": "merge", "keep": "fresh-keep", "absorb": target})
                }
                "reverse" => create(json!({
                    "type": "reverse", "date": "2026-01-20", "target": target
                })),
                _ => unreachable!(),
            };
            let actual = outcome(&mut state, "under-test", body);
            if actual != expected {
                failures.push(format!(
                    "{kind} {target}: expected {expected}, got {actual}"
                ));
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn op_effects_follow_the_plan_table() {
    let mut state = state(&fixture_ops());
    let amended = state
        .commit(
            "amend",
            op(json!({
                "op": "amend", "target": "draft",
                "entry": manual("*", "5.00", json!({"tags": ["fixed"]}))
            })),
        )
        .unwrap();
    assert_eq!(amended.changed, ["draft"]);
    assert!(amended.status_changes.is_empty());
    let Op::Amend { entry, .. } = amended.op else {
        panic!("amend body");
    };
    assert!(matches!(
        entry,
        Entry::Transaction {
            flag: Flag::Cleared,
            ..
        }
    ));
    // Setting `*` confirms the entry, so it is immutable from now on.
    let error = state
        .commit(
            "void-confirmed",
            op(json!({"op": "void", "target": "draft"})),
        )
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Invariant);

    let voided = state
        .commit("void", op(json!({"op": "void", "target": "email"})))
        .unwrap();
    assert!(voided.changed.is_empty());
    assert_eq!(
        voided.status_changes,
        [("email".to_string(), Status::Voided)]
    );
    // Merge after void loses the race with `merged`.
    let fresh = op(create(manual("*", "4.50", json!({}))));
    state.commit("late-keep", fresh).unwrap();
    let error = state
        .commit(
            "late-merge",
            op(json!({"op": "merge", "keep": "late-keep", "absorb": "email"})),
        )
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Merged);

    let dismissed = state
        .commit(
            "dismiss",
            op(json!({"op": "dismiss_duplicate", "target": "hinted"})),
        )
        .unwrap();
    assert_eq!(dismissed.changed, ["hinted"]);
    let Some(Entry::Transaction { meta, flag, .. }) = state.entry("hinted") else {
        panic!("hinted entry");
    };
    assert!(meta.is_empty());
    assert_eq!(*flag, Flag::Draft);
    assert_eq!(state.status("hinted"), Some(Status::Active));
}

#[test]
fn malformed_ops_are_schema_errors() {
    for body in [
        json!([]),
        json!({"op": "explode"}),
        json!({"op": "void"}),
        json!({"op": "void", "target": "x", "extra": 1}),
        json!({"op": "create", "type": "open", "date": "2026-01-01", "account": "Assets:Bank"}),
        json!({"type": "transaction", "date": "2026-01-02", "flag": "?", "narration": "x", "postings": []}),
        json!({"type": "budget", "date": "2026-01-02", "account": "Expenses:Coffee",
               "period": "fortnightly", "amount": {"number": "1", "currency": "SGD"}}),
    ] {
        let error = Op::from_body(body.clone()).unwrap_err();
        assert_eq!(error.code, ErrorCode::Schema, "{body}");
    }
    let mut state = state(&base());
    let not_a_transaction = json!({
        "op": "amend", "target": "open-card",
        "entry": {"type": "close", "date": "2026-02-01", "account": "Liabilities:Card"},
    });
    assert_eq!(outcome(&mut state, "amend", not_a_transaction), "schema");
    let error = state
        .commit("", op(create(manual("*", "1", json!({})))))
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Schema);
    assert_eq!(
        outcome(&mut state, "open-card", open("Assets:Other")),
        "invariant"
    );
    let self_merge = json!({"op": "merge", "keep": "x", "absorb": "x"});
    assert_eq!(outcome(&mut state, "self", self_merge), "invariant");
}

#[test]
fn unmerge_requires_an_untouched_merge_in_effect() {
    let fixture = state(&fixture_ops());
    let mut missing = fixture.clone();
    assert_eq!(
        outcome(&mut missing, "undo", unmerge("nope")),
        "stale_target"
    );
    for not_a_merge in ["confirmed", "void-op"] {
        let mut state = fixture.clone();
        assert_eq!(
            outcome(&mut state, "undo", unmerge(not_a_merge)),
            "invariant"
        );
    }

    let mut twice = fixture.clone();
    assert_eq!(outcome(&mut twice, "undo", unmerge("merge-op")), "ok");
    assert_eq!(
        outcome(&mut twice, "undo-again", unmerge("merge-op")),
        "stale_target"
    );

    let mut reversed = fixture.clone();
    let reversal = create(json!({"type": "reverse", "date": "2026-01-20", "target": "keeper"}));
    reversed.commit("reverse-keeper", op(reversal)).unwrap();
    assert!(!reversed.merges()[0].undoable);
    assert_eq!(
        outcome(&mut reversed, "undo", unmerge("merge-op")),
        "invariant"
    );

    // A later merge into the same entry must be undone first.
    let mut stacked = fixture.clone();
    let late = op(create(email("6.00", "e3", "purchase")));
    stacked.commit("late", late).unwrap();
    let second = json!({"op": "merge", "keep": "keeper", "absorb": "late"});
    stacked.commit("merge-2", op(second)).unwrap();
    assert_eq!(
        outcome(&mut stacked, "undo-1", unmerge("merge-op")),
        "invariant"
    );
    assert_eq!(outcome(&mut stacked, "undo-2", unmerge("merge-2")), "ok");
    assert_eq!(outcome(&mut stacked, "undo-1", unmerge("merge-op")), "ok");
    let mut never_merged: Vec<_> = fixture_ops()
        .into_iter()
        .filter(|(id, _)| *id != "merge-op")
        .collect();
    never_merged.push(("late", create(email("6.00", "e3", "purchase"))));
    assert_eq!(snapshot(&stacked), snapshot(&state(&never_merged)));
}

#[test]
fn merge_then_unmerge_restores_the_exact_state() {
    let mut ops = base();
    ops.extend([
        (
            "manual",
            create(manual(
                "!",
                "4.50",
                json!({"tags": ["coffee"], "meta": {"possible_duplicate_of": "email"}}),
            )),
        ),
        ("email", create(email("4.50", "e1", "purchase"))),
    ]);
    let mut state = state(&ops);
    let before = snapshot(&state);

    let merge = json!({"op": "merge", "keep": "manual", "absorb": "email", "auto": true});
    let merged = state.commit("merge", op(merge.clone())).unwrap();
    assert_eq!(serde_json::to_value(&merged.op).unwrap(), merge);
    assert_eq!(merged.changed, ["manual"]);
    assert_eq!(
        merged.status_changes,
        [("email".to_string(), Status::Merged)]
    );
    assert_eq!(
        merged.alias_changes,
        [(
            "SQ *BLUE BOTTLE".to_string(),
            Some(Alias {
                payee: "Blue Bottle".into(),
                account: Some("Expenses:Coffee".into()),
            })
        )]
    );
    assert_eq!(
        serde_json::to_value(state.entry("manual").unwrap()).unwrap(),
        // An automatic merge leaves the draft for the user to confirm.
        json!({
            "type": "transaction", "date": "2026-01-05", "flag": "!", "payee": "Blue Bottle",
            "narration": "Coffee", "tags": ["coffee"], "links": ["email-e1"],
            "meta": {
                "auto_merged": "true", "bank_merchant": "SQ *BLUE BOTTLE", "card_last4": "4242",
                "email_fingerprint": "e1", "kind": "purchase", "source": "email",
            },
            "postings": [posting("Liabilities:Card", "-4.50"), posting("Expenses:Coffee", "4.50")],
        }),
    );
    let export = state.ledger().unwrap().export();
    assert!(!export.contains("\"BLUE BOTTLE\" \"Coffee\""), "{export}");
    assert!(export.contains("! \"Blue Bottle\" \"Coffee\" #coffee ^email-e1\n"));
    assert_eq!(
        state.ledger().unwrap().report("balances", None).unwrap()[1],
        json!({"account": "Liabilities:Card", "currency": "SGD", "number": "-4.5"}),
    );
    assert_eq!(state.learned_aliases()["SQ *BLUE BOTTLE"].merge_op, "merge");

    let undone = state.commit("unmerge", op(unmerge("merge"))).unwrap();
    assert_eq!(undone.changed, ["manual"]);
    assert_eq!(
        undone.status_changes,
        [("email".to_string(), Status::Active)]
    );
    assert_eq!(
        undone.alias_changes,
        [("SQ *BLUE BOTTLE".to_string(), None)]
    );
    assert_eq!(snapshot(&state), before);
}

#[test]
fn a_later_merge_shadows_an_alias_until_it_is_undone() {
    let mut ops = base();
    ops.extend([
        ("first", create(manual("*", "4.50", json!({})))),
        ("first-email", create(email("4.50", "e1", "purchase"))),
        (
            "merge-1",
            json!({"op": "merge", "keep": "first", "absorb": "first-email"}),
        ),
        (
            "second",
            create(spend(
                "*",
                "Bottle Cafe",
                "5.00",
                "Expenses:Uncategorized",
                json!({}),
            )),
        ),
        ("second-email", create(email("5.00", "e2", "purchase"))),
    ]);
    let mut state = state(&ops);
    let merge = json!({"op": "merge", "keep": "second", "absorb": "second-email"});
    let merged = state.commit("merge-2", op(merge)).unwrap();
    let shadow = Alias {
        payee: "Bottle Cafe".into(),
        account: Some("Expenses:Uncategorized".into()),
    };
    assert_eq!(
        merged.alias_changes,
        [("SQ *BLUE BOTTLE".to_string(), Some(shadow))]
    );
    let undone = state.commit("undo-2", op(unmerge("merge-2"))).unwrap();
    let restored = Alias {
        payee: "Blue Bottle".into(),
        account: Some("Expenses:Coffee".into()),
    };
    assert_eq!(
        undone.alias_changes,
        [("SQ *BLUE BOTTLE".to_string(), Some(restored))]
    );
}

#[test]
fn hold_to_settled_merge_takes_the_settled_amount_and_unmerge_restores_the_hold() {
    let mut ops = base();
    ops.extend([
        ("hold", create(email("50.00", "hold", "auth_hold"))),
        (
            "categorize",
            json!({
                "op": "amend", "target": "hold",
                "entry": spend("!", "Blue Bottle", "50.00", "Expenses:Coffee", json!({
                    "links": ["email-hold"],
                    "meta": {"source": "email", "bank_merchant": "SQ *BLUE BOTTLE", "kind": "auth_hold"},
                })),
            }),
        ),
        ("settled", create(email("57.50", "settled", "purchase"))),
    ]);
    let mut state = state(&ops);
    let before = snapshot(&state);

    // The user's merge confirms the hold; an automatic one would leave it a draft.
    let merge = json!({"op": "merge", "keep": "hold", "absorb": "settled"});
    let merged = state.commit("merge", op(merge)).unwrap();
    let rows = merged.ledger.materialize("hold").unwrap();
    assert_eq!(rows.1[0].units_num, "-57.50");
    assert_eq!(rows.1[1].account, "Expenses:Coffee");
    assert_eq!(rows.1[1].units_num, "57.50");
    let Some(Entry::Transaction {
        flag, meta, links, ..
    }) = state.entry("hold")
    else {
        panic!("hold entry");
    };
    assert_eq!(*flag, Flag::Cleared);
    assert_eq!(meta["kind"], "purchase");
    assert_eq!(meta["email_fingerprint"], "settled");
    assert_eq!(links, &["email-hold", "email-settled"]);
    assert_eq!(
        state
            .ledger()
            .unwrap()
            .report("balances", Some("Expenses"))
            .unwrap(),
        json!([{"account": "Expenses:Coffee", "currency": "SGD", "number": "57.5"}]),
    );

    state.commit("unmerge", op(unmerge("merge"))).unwrap();
    assert_eq!(snapshot(&state), before);
    let Some(Entry::Transaction { postings, flag, .. }) = state.entry("hold") else {
        panic!("hold entry");
    };
    assert_eq!(postings[1].units.number, "50.00");
    assert_eq!(*flag, Flag::Draft);
}

#[test]
fn hold_to_settled_merge_rejects_mismatched_shapes() {
    let hold = |extra: Value| {
        let mut entry = email("50.00", "hold", "auth_hold");
        for (key, value) in extra.as_object().unwrap() {
            entry[key] = value.clone();
        }
        entry
    };
    let cases = [
        // A confirmed hold keeps its amount unless the settled amount is equal.
        (
            hold(json!({"flag": "*"})),
            email("57.50", "s", "purchase"),
            "invariant",
        ),
        (
            hold(json!({"flag": "*"})),
            email("50", "s", "purchase"),
            "ok",
        ),
        (
            hold(json!({})),
            spend(
                "!",
                "x",
                "57.50",
                "Assets:Bank",
                json!({"meta": {"source": "email"}}),
            ),
            "ok",
        ),
        (
            hold(json!({})),
            {
                let mut refund = email("57.50", "s", "refund");
                refund["postings"] = json!([
                    posting("Liabilities:Card", "57.50"),
                    posting("Expenses:Uncategorized", "-57.50"),
                ]);
                refund
            },
            "invariant",
        ),
        (
            hold(json!({})),
            {
                let mut other = email("57.50", "s", "purchase");
                other["postings"] = json!([
                    posting("Assets:Bank", "-57.50"),
                    posting("Expenses:Coffee", "57.50"),
                ]);
                other
            },
            "invariant",
        ),
        (
            hold(json!({"postings": [
                posting("Liabilities:Card", "-50.00"),
                posting("Expenses:Coffee", "20.00"),
                posting("Expenses:Uncategorized", "30.00"),
            ]})),
            email("57.50", "s", "purchase"),
            "invariant",
        ),
    ];
    for (index, (hold, settled, expected)) in cases.into_iter().enumerate() {
        let mut ops = base();
        ops.extend([("hold", create(hold)), ("settled", create(settled))]);
        let mut state = state(&ops);
        let merge = json!({"op": "merge", "keep": "hold", "absorb": "settled"});
        assert_eq!(
            outcome(&mut state, "merge", merge),
            expected,
            "case {index}"
        );
    }
}

#[test]
fn void_excludes_an_entry_from_balances_budgets_and_export() {
    let mut ops = base();
    ops.extend([
        (
            "budget",
            create(json!({
                "type": "budget", "date": "2026-01-01", "account": "Expenses:Coffee",
                "period": "monthly", "amount": {"number": "80", "currency": "SGD"},
            })),
        ),
        ("kept", create(manual("*", "4.50", json!({})))),
        (
            "mistake",
            create(manual("!", "99.00", json!({"narration": "Typo"}))),
        ),
    ]);
    let mut state = state(&ops);
    let balances = |state: &LedgerState| {
        state
            .ledger()
            .unwrap()
            .report("balances", Some("Expenses"))
            .unwrap()
    };
    assert_eq!(balances(&state)[0]["number"], "103.5");
    state
        .commit("void", op(json!({"op": "void", "target": "mistake"})))
        .unwrap();
    assert_eq!(state.status("mistake"), Some(Status::Voided));
    assert_eq!(
        balances(&state),
        json!([{"account": "Expenses:Coffee", "currency": "SGD", "number": "4.5"}]),
    );
    let ledger = state.ledger().unwrap();
    assert!(!ledger.export().contains("99.00"));
    assert!(!ledger.export().contains("Typo"));
    assert_eq!(
        ledger
            .report("budgets", None)
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        ledger
            .report("transactions", None)
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn a_void_that_breaks_a_later_assertion_is_rejected_atomically() {
    let mut ops = base();
    ops.extend([
        (
            "deposit",
            create(json!({
                "type": "transaction", "date": "2026-01-02", "flag": "!", "narration": "Pay",
                "postings": [posting("Assets:Bank", "10"), posting("Liabilities:Card", "-10")],
            })),
        ),
        (
            "assert",
            create(json!({
                "type": "balance", "date": "2026-01-03", "account": "Assets:Bank",
                "amount": {"number": "10", "currency": "SGD"},
            })),
        ),
    ]);
    let mut state = state(&ops);
    let void = json!({"op": "void", "target": "deposit"});
    assert_eq!(outcome(&mut state, "void", void), "invariant");
    assert_eq!(state.status("deposit"), Some(Status::Active));
}

#[test]
fn commit_rejects_ops_that_would_make_the_ledger_unexportable() {
    let open =
        |account: &str| create(json!({"type": "open", "date": "2026-01-01", "account": account}));
    let transfer = |number: &str| {
        create(json!({
            "type": "transaction", "date": "2026-01-02", "narration": "Transfer",
            "postings": [
                {"account": "Assets:Cash", "units": {"number": number, "currency": "USD"}},
                {"account": "Equity:Opening", "units": {"number": format!("-{number}"), "currency": "USD"}},
            ],
        }))
    };
    let mut state = state(&[
        ("cash", open("Assets:Cash")),
        ("equity", open("Equity:Opening")),
        ("big", transfer("1000000000000000000000000")),
    ]);
    let error = state
        .commit("tiny", op(transfer("0.00000001")))
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Invariant);
    assert!(error.message.contains("decimal precision"), "{error}");
    assert_eq!(state.status("tiny"), None);
    state.ledger().unwrap().validate_export().unwrap();
}

const V1_BODIES: [(&str, &str); 4] = [
    (
        "cash",
        r#"{"type":"open","date":"2026-01-01","account":"Assets:Cash","currencies":[],"booking":"STRICT"}"#,
    ),
    (
        "coffee",
        r#"{"type":"open","date":"2026-01-01","account":"Expenses:Coffee","currencies":[],"booking":"STRICT"}"#,
    ),
    (
        "flat-white",
        r#"{"type":"transaction","date":"2026-01-02","payee":"Café","narration":"Flat white","postings":[{"account":"Assets:Cash","units":{"number":"-5.25","currency":"SGD"}},{"account":"Expenses:Coffee","units":{"number":"5.25","currency":"SGD"}}]}"#,
    ),
    (
        "undo",
        r#"{"type":"reverse","date":"2026-01-03","target":"flat-white"}"#,
    ),
];

#[test]
fn v1_bodies_load_as_creates_with_v2_defaults() {
    let history: Vec<_> = V1_BODIES
        .iter()
        .map(|(id, body)| (id.to_string(), Op::from_json(body).unwrap()))
        .collect();
    let mut state = LedgerState::replay(history.clone()).unwrap();
    let Some(Entry::Transaction {
        flag,
        tags,
        links,
        meta,
        ..
    }) = state.entry("flat-white")
    else {
        panic!("v1 transaction");
    };
    assert_eq!(*flag, Flag::Cleared);
    assert!(tags.is_empty() && links.is_empty() && meta.is_empty());
    for ((_, body), (_, op)) in V1_BODIES.iter().zip(&history) {
        let Op::Create { entry } = op else {
            panic!("v1 body is a create");
        };
        // The canonical v2 body wraps the byte-identical v1 entry.
        assert_eq!(serde_json::to_string(entry).unwrap(), *body);
        assert_eq!(
            serde_json::to_string(op).unwrap(),
            format!(r#"{{"op":"create","entry":{body}}}"#)
        );
    }
    let records = state.records();
    assert_eq!(
        state.ledger().unwrap().export(),
        Ledger::build(records).unwrap().export()
    );

    // v2 ops extend v1 history.
    let draft = create(json!({
        "type": "transaction", "date": "2026-01-04", "flag": "!", "narration": "Tea",
        "postings": [
            {"account": "Assets:Cash", "units": {"number": "-3", "currency": "SGD"}},
            {"account": "Expenses:Coffee", "units": {"number": "3", "currency": "SGD"}},
        ],
    }));
    state.commit("tea", op(draft)).unwrap();
    state
        .commit("drop-tea", op(json!({"op": "void", "target": "tea"})))
        .unwrap();
    // A confirmed v1 transaction is immutable and already reversed.
    let void = json!({"op": "void", "target": "flat-white"});
    assert_eq!(outcome(&mut state, "void-v1", void), "invariant");
}

#[test]
fn export_writes_flags_tags_links_metadata_and_budgets() {
    let open =
        |account: &str| create(json!({"type": "open", "date": "2026-01-01", "account": account}));
    let state = state(&[
        ("open-card", open("Liabilities:Card")),
        ("open-coffee", open("Expenses:Coffee")),
        (
            "budget",
            create(json!({
                "type": "budget", "date": "2026-01-01", "account": "Expenses:Coffee",
                "period": "monthly", "amount": {"number": "80.00", "currency": "SGD"},
            })),
        ),
        (
            "coffee",
            create(json!({
                "type": "transaction", "date": "2026-01-02", "flag": "!",
                "payee": "Blue \"Bottle\"", "narration": "Flat white",
                "tags": ["coffee", "trip-2026"], "links": ["email-8f3a1c"],
                "meta": {"source": "email", "bank_merchant": "SQ *BLUE \\ BOTTLE", "card_last4": "4242"},
                "postings": [posting("Liabilities:Card", "-4.50"), posting("Expenses:Coffee", "4.50")],
            })),
        ),
    ]);
    assert_eq!(
        state.ledger().unwrap().export(),
        [
            r#"option "operating_currency" "SGD""#,
            "",
            r#"2026-01-01 open Liabilities:Card "STRICT""#,
            r#"2026-01-01 open Expenses:Coffee "STRICT""#,
            r#"2026-01-01 custom "budget" Expenses:Coffee "monthly" 80.00 SGD"#,
            r#"2026-01-02 ! "Blue \"Bottle\"" "Flat white" #coffee #trip-2026 ^email-8f3a1c"#,
            r#"  bank_merchant: "SQ *BLUE \\ BOTTLE""#,
            r#"  card_last4: "4242""#,
            r#"  source: "email""#,
            "  Liabilities:Card  -4.50 SGD",
            "  Expenses:Coffee  4.50 SGD",
            "",
            "",
        ]
        .join("\n"),
    );
    let ledger = state.ledger().unwrap();
    let transactions = ledger.report("transactions", None).unwrap();
    assert_eq!(transactions[0]["flag"], "!");
    assert_eq!(transactions[0]["links"], json!(["email-8f3a1c"]));
    assert_eq!(transactions[0]["meta"]["card_last4"], "4242");
}

fn syntax_ledger() -> LedgerState {
    let mut ops = base();
    let mut absorbed = email("4.50", "e1", "purchase");
    absorbed["narration"] = json!("Merged draft");
    ops.push(("open-salary", open("Income:Salary")));
    ops.push(("open-closed", open("Assets:Closed")));
    for (index, period) in ["daily", "weekly", "monthly", "quarterly", "yearly"]
        .into_iter()
        .enumerate()
    {
        let id: &'static str = [
            "b-daily",
            "b-weekly",
            "b-monthly",
            "b-quarterly",
            "b-yearly",
        ][index];
        ops.push((
            id,
            create(json!({
                "type": "budget", "date": format!("2026-01-0{}", index + 1),
                "account": "Expenses:Coffee", "period": period,
                "amount": {"number": format!("{}.50", index + 1), "currency": "SGD"},
            })),
        ));
    }
    ops.extend([
        (
            "commodity",
            create(json!({
                "type": "commodity", "date": "2026-01-01", "currency": "USD",
            })),
        ),
        (
            "price",
            create(json!({
                "type": "price", "date": "2026-01-02", "currency": "USD",
                "amount": {"number": "1.30", "currency": "SGD"},
            })),
        ),
        (
            "salary",
            create(json!({
                "type": "transaction", "date": "2026-01-01", "narration": "Salary",
                "tags": ["pay/2026.01", "A-b_c"], "links": ["payslip-1"],
                "meta": {"employer-id": "ACME \"Inc\" \\ Ltd", "note": "Café ☕"},
                "postings": [posting("Assets:Bank", "1000"), posting("Income:Salary", "-1000")],
            })),
        ),
        (
            "manual",
            create(manual(
                "!",
                "4.50",
                json!({"meta": {"possible_duplicate_of": "email"}}),
            )),
        ),
        ("email", create(absorbed)),
        (
            "merge",
            json!({"op": "merge", "keep": "manual", "absorb": "email", "auto": true}),
        ),
        ("hold", create(email("50.00", "h", "auth_hold"))),
        ("settled", create(email("57.50", "s", "purchase"))),
        (
            "settle",
            json!({"op": "merge", "keep": "hold", "absorb": "settled"}),
        ),
        (
            "typo",
            create(manual("!", "99", json!({"narration": "Voided draft"}))),
        ),
        ("void", json!({"op": "void", "target": "typo"})),
        (
            "hinted",
            create(manual(
                "!",
                "1.25",
                json!({"meta": {"possible_duplicate_of": "manual"}}),
            )),
        ),
        (
            "dismiss",
            json!({"op": "dismiss_duplicate", "target": "hinted"}),
        ),
        ("refund", create(manual("*", "8", json!({})))),
        (
            "reverse",
            create(json!({"type": "reverse", "date": "2026-01-09", "target": "refund"})),
        ),
        (
            "balance",
            create(json!({
                "type": "balance", "date": "2026-01-02", "account": "Assets:Bank",
                "amount": {"number": "1000", "currency": "SGD"},
            })),
        ),
        (
            "close",
            create(json!({
                "type": "close", "date": "2026-01-10", "account": "Assets:Closed",
            })),
        ),
    ]);
    state(&ops)
}

#[test]
fn every_directive_exports_validly() {
    let ledger = syntax_ledger().ledger().unwrap();
    ledger.validate_export().unwrap();
    let export = ledger.export();
    for needle in [
        "option \"operating_currency\" \"SGD\"",
        "open Assets:Bank",
        "close Assets:Closed",
        "commodity USD",
        "balance Assets:Bank 1000 SGD",
        "price USD 1.30 SGD",
        "2026-01-09 *",
        "custom \"budget\" Expenses:Coffee \"quarterly\" 4.50 SGD",
        "#pay/2026.01 #A-b_c ^payslip-1",
        "  employer-id: \"ACME \\\"Inc\\\" \\\\ Ltd\"",
        "! \"Blue Bottle\" \"Coffee\"\n",
        "  auto_merged: \"true\"",
        "  Liabilities:Card  -57.50 SGD",
    ] {
        assert!(export.contains(needle), "missing {needle:?} in\n{export}");
    }
    assert!(!export.contains("Voided draft"));
    assert!(!export.contains("Merged draft"));
    assert!(!export.contains("possible_duplicate_of"));
}

#[test]
#[ignore = "requires the upstream bean-check command on PATH"]
fn beancount_accepts_every_directive() {
    let ledger = syntax_ledger().ledger().unwrap();
    bean_check(&ledger.export()).unwrap();
}

#[test]
#[ignore = "requires uv and the Fava smoke script dependencies"]
fn fava_accepts_every_directive_and_calculates_budgets() {
    use std::process::Command;

    let export = syntax_ledger().ledger().unwrap().export();
    let script = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fava_smoke.py");
    check_export(
        &export,
        Command::new("uv").args(["run", "--python", "3.13", "--script", script]),
    )
    .unwrap();
}

// Review findings (REVIEW-m2-ops.md).

#[test]
fn merge_into_a_reversed_keep_is_rejected() {
    let mut ops = base();
    ops.extend([
        ("coffee", create(manual("*", "4.50", json!({})))),
        (
            "undo",
            create(json!({"type": "reverse", "date": "2026-01-06", "target": "coffee"})),
        ),
        ("email", create(email("4.50", "e1", "purchase"))),
    ]);
    let mut state = state(&ops);
    let merge = json!({"op": "merge", "keep": "coffee", "absorb": "email"});
    assert_eq!(outcome(&mut state, "merge", merge), "invariant");
    // The real charge from the email stays on the card.
    assert_eq!(
        state
            .ledger()
            .unwrap()
            .report("balances", Some("Liabilities"))
            .unwrap(),
        json!([{"account": "Liabilities:Card", "currency": "SGD", "number": "-4.5"}]),
    );
    // The op rules alone refuse a second reversal, before any ledger build.
    let again = create(json!({"type": "reverse", "date": "2026-01-07", "target": "coffee"}));
    let error = state.clone().apply("undo-2", op(again)).unwrap_err();
    assert_eq!(error.code, ErrorCode::Invariant);
    assert!(error.message.contains("already reversed"), "{error}");
}

#[test]
fn settle_after_a_hold_was_absorbed() {
    for first_keep in [
        manual("!", "50.00", json!({})),
        email("50.00", "h0", "auth_hold"),
    ] {
        let mut ops = base();
        ops.extend([
            ("keep", create(first_keep)),
            ("hold", create(email("55.00", "h", "auth_hold"))),
            (
                "m1",
                json!({"op": "merge", "keep": "keep", "absorb": "hold"}),
            ),
            ("settled", create(email("57.50", "s", "purchase"))),
        ]);
        let mut state = state(&ops);
        // Absorbing the hold leaves `keep` a draft hold.
        let Some(Entry::Transaction { flag, meta, .. }) = state.entry("keep") else {
            panic!("keep entry");
        };
        assert_eq!(*flag, Flag::Draft);
        assert_eq!(meta["kind"], "auth_hold");
        let before = snapshot(&state);

        let settle = json!({"op": "merge", "keep": "keep", "absorb": "settled"});
        assert_eq!(outcome(&mut state, "m2", settle), "ok");
        let Some(Entry::Transaction {
            flag,
            meta,
            postings,
            ..
        }) = state.entry("keep")
        else {
            panic!("keep entry");
        };
        assert_eq!(*flag, Flag::Cleared);
        assert_eq!(meta["kind"], "purchase");
        assert_eq!(postings[0].units.number, "-57.50");
        assert_eq!(outcome(&mut state, "undo", unmerge("m2")), "ok");
        assert_eq!(snapshot(&state), before);
    }

    // A confirmed entry that absorbs a hold stays confirmed, so its amount is final.
    let mut ops = base();
    ops.extend([
        ("keep", create(manual("*", "50.00", json!({})))),
        ("hold", create(email("55.00", "h", "auth_hold"))),
        (
            "m1",
            json!({"op": "merge", "keep": "keep", "absorb": "hold"}),
        ),
        ("tip", create(email("57.50", "s1", "purchase"))),
        ("exact", create(email("50", "s2", "purchase"))),
    ]);
    let mut state = state(&ops);
    let tip = json!({"op": "merge", "keep": "keep", "absorb": "tip"});
    assert_eq!(outcome(&mut state, "m2", tip), "invariant");
    let exact = json!({"op": "merge", "keep": "keep", "absorb": "exact"});
    assert_eq!(outcome(&mut state, "m3", exact), "ok");
}

#[test]
fn confirming_a_draft_strips_its_duplicate_hint() {
    let hint = |extra: &str| json!({"meta": {"possible_duplicate_of": "x", "note": extra}});
    let mut ops = base();
    ops.push(("hinted", create(manual("!", "4.50", hint("first")))));
    let mut state = state(&ops);
    // A draft amend keeps the hint.
    let draft =
        json!({"op": "amend", "target": "hinted", "entry": manual("!", "4.50", hint("draft"))});
    state.commit("edit", op(draft)).unwrap();
    let meta = |state: &LedgerState| match state.entry("hinted") {
        Some(Entry::Transaction { meta, .. }) => serde_json::to_value(meta).unwrap(),
        _ => panic!("hinted entry"),
    };
    assert_eq!(
        meta(&state),
        json!({"possible_duplicate_of": "x", "note": "draft"})
    );

    let confirm =
        json!({"op": "amend", "target": "hinted", "entry": manual("*", "4.50", hint("done"))});
    let confirmed = state.commit("confirm", op(confirm)).unwrap();
    assert_eq!(
        serde_json::to_value(&confirmed.op).unwrap()["entry"]["meta"],
        json!({"note": "done"}),
    );
    assert_eq!(meta(&state), json!({"note": "done"}));

    // A confirmed transaction cannot be created with a hint (invariant, ledger rule).
    let create_hinted = create(manual("*", "1.00", hint("new")));
    assert_eq!(outcome(&mut state, "bad", create_hinted), "invariant");
}

#[test]
fn budgets_can_be_amended_and_voided() {
    let mut ops = base();
    ops.extend([
        ("budget", create(budget("Expenses:Coffee", "8000"))),
        ("draft", create(manual("!", "4.50", json!({})))),
    ]);
    let mut state = state(&ops);
    let fix = json!({"op": "amend", "target": "budget", "entry": budget("Expenses:Coffee", "80")});
    let amended = state.commit("fix", op(fix)).unwrap();
    assert_eq!(amended.changed, ["budget"]);
    let export = amended.ledger.export();
    assert!(export.contains("custom \"budget\" Expenses:Coffee \"monthly\" 80 SGD\n"));
    assert!(!export.contains("8000"));
    assert_eq!(
        amended.ledger.materialize("budget").unwrap().0.kind,
        "budget"
    );

    // amend keeps the entry type.
    let to_transaction =
        json!({"op": "amend", "target": "budget", "entry": manual("!", "1", json!({}))});
    assert_eq!(outcome(&mut state, "a1", to_transaction), "invariant");
    let to_budget =
        json!({"op": "amend", "target": "draft", "entry": budget("Expenses:Coffee", "1")});
    assert_eq!(outcome(&mut state, "a2", to_budget), "invariant");

    let voided = state
        .commit("drop", op(json!({"op": "void", "target": "budget"})))
        .unwrap();
    assert_eq!(
        voided.status_changes,
        [("budget".to_string(), Status::Voided)]
    );
    assert!(!voided.ledger.export().contains("custom"));
    assert_eq!(voided.ledger.report("budgets", None).unwrap(), json!([]));
    let again =
        json!({"op": "amend", "target": "budget", "entry": budget("Expenses:Coffee", "70")});
    assert_eq!(outcome(&mut state, "a3", again), "merged");
}

#[test]
fn a_draft_hold_can_be_absorbed_again_and_unwinds_last_first() {
    let mut ops = base();
    ops.extend([
        ("manual", create(manual("!", "50.00", json!({})))),
        ("hold", create(email("55.00", "h", "auth_hold"))),
        ("card", create(manual("*", "55.00", json!({})))),
    ]);
    let mut state = state(&ops);
    let before = snapshot(&state);
    let m1 = json!({"op": "merge", "keep": "manual", "absorb": "hold"});
    assert_eq!(outcome(&mut state, "m1", m1), "ok");
    let after_m1 = snapshot(&state);
    // `manual` is now a draft hold from email, which a later merge may absorb.
    let m2 = json!({"op": "merge", "keep": "card", "absorb": "manual"});
    assert_eq!(outcome(&mut state, "m2", m2), "ok");
    assert_eq!(state.status("manual"), Some(Status::Merged));
    let Some(Entry::Transaction { flag, meta, .. }) = state.entry("card") else {
        panic!("card entry");
    };
    assert_eq!((*flag, meta["kind"].as_str()), (Flag::Cleared, "auth_hold"));

    assert_eq!(outcome(&mut state, "u1", unmerge("m1")), "invariant");
    assert_eq!(outcome(&mut state, "u2", unmerge("m2")), "ok");
    assert_eq!(snapshot(&state), after_m1);
    assert_eq!(outcome(&mut state, "u1", unmerge("m1")), "ok");
    assert_eq!(snapshot(&state), before);
}

// Re-review R1: a merge that absorbed a hold leaves `keep` a draft.

fn hold_absorbed() -> LedgerState {
    let mut ops = base();
    ops.extend([
        ("keep", create(manual("!", "50.00", json!({})))),
        ("hold", create(email("55.00", "h", "auth_hold"))),
        (
            "m1",
            json!({"op": "merge", "keep": "keep", "absorb": "hold", "auto": true}),
        ),
    ]);
    state(&ops)
}

fn unmerge_error(state: &mut LedgerState, merge_op: &str) -> OpError {
    let body = op(unmerge(merge_op));
    let error = state.commit("u", body).unwrap_err();
    assert_eq!(error.code, ErrorCode::Invariant, "{error}");
    error
}

#[test]
fn amending_a_hold_absorbing_keep_disables_undo() {
    let mut state = hold_absorbed();
    let mut entry = serde_json::to_value(state.entry("keep").unwrap()).unwrap();
    entry["narration"] = json!("Dinner");
    let amend = json!({"op": "amend", "target": "keep", "entry": entry});
    state.commit("categorize", op(amend)).unwrap();
    assert!(!state.merges()[0].undoable);
    let error = unmerge_error(&mut state, "m1");
    assert!(error.message.contains("it was amended"), "{error}");
}

#[test]
fn voiding_a_merge_keep_requires_unmerge_first() {
    let mut state = hold_absorbed();
    let before = snapshot(&state);
    let error = state
        .clone()
        .commit("v", op(json!({"op": "void", "target": "keep"})))
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Invariant);
    assert!(
        error.message.contains("keep of merge m1; unmerge first"),
        "{error}"
    );
    assert_eq!(snapshot(&state), before);

    assert_eq!(outcome(&mut state, "undo", unmerge("m1")), "ok");
    let voided = state
        .commit("v", op(json!({"op": "void", "target": "keep"})))
        .unwrap();
    assert_eq!(
        voided.status_changes,
        [("keep".to_string(), Status::Voided)]
    );
    // The hold came back with the unmerge and stays.
    assert_eq!(state.status("hold"), Some(Status::Active));
}

#[test]
fn an_absorbed_keep_blocks_undo_until_the_later_merge_is_undone() {
    let mut state = hold_absorbed();
    let card = op(create(manual("*", "55.00", json!({}))));
    state.commit("card", card).unwrap();
    let chain = json!({"op": "merge", "keep": "card", "absorb": "keep"});
    assert_eq!(outcome(&mut state, "m2", chain), "ok");
    let error = unmerge_error(&mut state, "m1");
    assert!(
        error.message.contains("absorbed by a later merge"),
        "{error}"
    );
    assert_eq!(outcome(&mut state, "u2", unmerge("m2")), "ok");
    assert_eq!(outcome(&mut state, "u1", unmerge("m1")), "ok");
}

// Integration review I1: once its merge can no longer be undone, a draft keep can be
// voided, and the void returns the absorbed email to review.

fn amend_narration(state: &mut LedgerState, id: &str, target: &str) {
    let mut entry = serde_json::to_value(state.entry(target).unwrap()).unwrap();
    entry["narration"] = json!("Dinner");
    let amend = json!({"op": "amend", "target": target, "entry": entry});
    state.commit(id, op(amend)).unwrap();
}

fn void(target: &str) -> Value {
    json!({"op": "void", "target": target})
}

fn changes(pairs: &[(&str, Status)]) -> Vec<(String, Status)> {
    pairs
        .iter()
        .map(|(id, status)| (id.to_string(), *status))
        .collect()
}

#[test]
fn voiding_an_amended_hold_keep_returns_the_absorbed_email() {
    let mut state = hold_absorbed();
    let hold = state.entry("hold").cloned();
    amend_narration(&mut state, "categorize", "keep");

    let voided = state.commit("drop", op(void("keep"))).unwrap();
    assert_eq!(
        voided.status_changes,
        changes(&[("keep", Status::Voided), ("hold", Status::Active)])
    );
    assert!(voided.changed.is_empty());
    assert_eq!(
        voided.alias_changes,
        [("SQ *BLUE BOTTLE".to_string(), None)]
    );
    assert!(state.merges().is_empty());
    assert!(state.learned_aliases().is_empty());
    // The email is back exactly as it was, and in the ledger in place of the draft.
    assert_eq!(state.entry("hold").cloned(), hold);
    let export = voided.ledger.export();
    assert!(export.contains("^email-h"), "{export}");
    assert!(!export.contains("Dinner"), "{export}");

    let error = state.clone().commit("u", op(unmerge("m1"))).unwrap_err();
    assert_eq!(error.code, ErrorCode::StaleTarget);
    assert!(
        error
            .message
            .contains("ended when its keep keep was voided"),
        "{error}"
    );
    // It can be reviewed again, for example merged into the right entry.
    let other = op(create(manual("!", "55.00", json!({}))));
    state.commit("right", other).unwrap();
    let merge = json!({"op": "merge", "keep": "right", "absorb": "hold"});
    assert_eq!(outcome(&mut state, "m2", merge), "ok");
}

#[test]
fn voiding_a_keep_waits_for_undo_then_ends_every_merge_it_keeps() {
    let mut ops = base();
    ops.extend([
        ("keep", create(manual("!", "50.00", json!({})))),
        ("h1", create(email("52.00", "h1", "auth_hold"))),
        ("h2", create(email("55.00", "h2", "auth_hold"))),
        ("m1", json!({"op": "merge", "keep": "keep", "absorb": "h1"})),
        ("m2", json!({"op": "merge", "keep": "keep", "absorb": "h2"})),
    ]);
    let mut state = state(&ops);
    // The latest merge can still be undone, so the void waits for it.
    let error = state.clone().commit("v", op(void("keep"))).unwrap_err();
    assert_eq!(error.code, ErrorCode::Invariant);
    assert!(
        error.message.contains("keep of merge m2; unmerge first"),
        "{error}"
    );

    amend_narration(&mut state, "categorize", "keep");
    let voided = state.commit("v", op(void("keep"))).unwrap();
    assert_eq!(
        voided.status_changes,
        changes(&[
            ("keep", Status::Voided),
            ("h1", Status::Active),
            ("h2", Status::Active)
        ])
    );
    assert!(state.merges().is_empty());
    for merge_op in ["m1", "m2"] {
        assert_eq!(outcome(&mut state, "u", unmerge(merge_op)), "stale_target");
    }
}

#[test]
fn voiding_a_keep_gives_back_a_chained_draft_hold_that_can_still_be_undone() {
    let mut ops = base();
    ops.extend([
        ("h0", create(email("50.00", "h0", "auth_hold"))),
        ("hold", create(email("52.00", "h", "auth_hold"))),
        ("m0", json!({"op": "merge", "keep": "hold", "absorb": "h0"})),
    ]);
    let mut state = state(&ops);
    let before_m0 = {
        let mut undo = state.clone();
        undo.commit("u0", op(unmerge("m0"))).unwrap();
        snapshot(&undo)
    };
    let after_m0 = snapshot(&state);
    state
        .commit("keep", op(create(manual("!", "50.00", json!({})))))
        .unwrap();
    let chain = json!({"op": "merge", "keep": "keep", "absorb": "hold"});
    assert_eq!(outcome(&mut state, "m1", chain), "ok");
    amend_narration(&mut state, "categorize", "keep");

    let voided = state.commit("v", op(void("keep"))).unwrap();
    assert_eq!(
        voided.status_changes,
        changes(&[("keep", Status::Voided), ("hold", Status::Active)])
    );
    // `hold` is back with its pre-chain version, so its own merge can still be undone.
    let merges = state.merges();
    assert_eq!(merges.len(), 1);
    assert_eq!(
        (merges[0].merge_op.as_str(), merges[0].undoable),
        ("m0", true)
    );
    assert_eq!(snapshot_without(&state, "keep"), after_m0);
    assert_eq!(outcome(&mut state, "u0", unmerge("m0")), "ok");
    assert_eq!(snapshot_without(&state, "keep"), before_m0);
}

/// M5 review finding 3: only the user confirms an entry. An automatic merge leaves
/// `keep`'s flag as it was, so a draft keep (a manual draft or an email hold) stays a
/// draft with the absorbed email's details. A user's merge still confirms it.
#[test]
fn an_automatic_merge_never_confirms_keep() {
    let flag_after = |keep: Value, absorb: Value, auto: bool| {
        let mut ops = base();
        ops.extend([("keep", create(keep)), ("absorb", create(absorb))]);
        let mut state = state(&ops);
        let merge = json!({"op": "merge", "keep": "keep", "absorb": "absorb", "auto": auto});
        state.commit("merge", op(merge)).unwrap();
        let Some(Entry::Transaction { flag, .. }) = state.entry("keep") else {
            panic!("keep entry");
        };
        *flag
    };
    let hold = || {
        spend(
            "!",
            "Blue Bottle",
            "50.00",
            "Expenses:Coffee",
            json!({
                "links": ["email-hold"],
                "meta": {"source": "email", "bank_merchant": "SQ *BLUE BOTTLE", "kind": "auth_hold"},
            }),
        )
    };
    let draft = || manual("!", "4.50", json!({}));
    assert_eq!(
        flag_after(draft(), email("4.50", "e1", "purchase"), true),
        Flag::Draft
    );
    assert_eq!(
        flag_after(hold(), email("57.50", "e2", "purchase"), true),
        Flag::Draft
    );
    assert_eq!(
        flag_after(draft(), email("4.50", "e1", "purchase"), false),
        Flag::Cleared
    );
    assert_eq!(
        flag_after(hold(), email("57.50", "e2", "purchase"), false),
        Flag::Cleared
    );
    let confirmed = manual("*", "4.50", json!({}));
    assert_eq!(
        flag_after(confirmed, email("4.50", "e1", "purchase"), true),
        Flag::Cleared
    );
}
