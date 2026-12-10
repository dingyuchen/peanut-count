use serde_json::{Value, json};

use crate::{
    email::MerchantAlias,
    ledger::{Entry, Flag},
    matcher::{
        self, MAX_HINTS, Match, Outcome, Relation, Request, Settings, Source, match_entry,
        normalize_merchant, similarity,
    },
    ops::{ErrorCode, LedgerState, Op, Status},
};

const DAY: &str = "2026-01-05";

/// Committed history as `(op_id, body)`; a bare entry body means create.
type Ops<'a> = Vec<(&'a str, Value)>;

fn op(body: Value) -> Op {
    Op::from_body(body).unwrap()
}

fn create(entry: Value) -> Value {
    json!({ "op": "create", "entry": entry })
}

fn posting(account: &str, number: &str, currency: &str) -> Value {
    json!({ "account": account, "units": { "number": number, "currency": currency } })
}

fn shift(days: i64) -> String {
    (DAY.parse::<chrono::NaiveDate>().unwrap() + chrono::Duration::days(days)).to_string()
}

/// An email-sourced card purchase as the email pipeline writes it: the card posting first.
fn email(merchant: &str, amount: &str, days: i64, kind: &str) -> Value {
    json!({
        "type": "transaction", "date": shift(days), "flag": "!", "payee": merchant,
        "narration": "Email purchase", "links": [format!("email-{}", amount.replace('.', ""))],
        "meta": { "source": "email", "kind": kind, "bank_merchant": merchant },
        "postings": [
            posting("Liabilities:Card", &format!("-{amount}"), "SGD"),
            posting("Expenses:Uncategorized", amount, "SGD"),
        ],
    })
}

/// A manual entry, with the counter-account first: posting order must not matter.
fn manual(flag: &str, payee: &str, amount: &str, days: i64) -> Value {
    json!({
        "type": "transaction", "date": shift(days), "flag": flag, "payee": payee,
        "narration": "Coffee",
        "postings": [
            posting("Expenses:Coffee", amount, "SGD"),
            posting("Liabilities:Card", &format!("-{amount}"), "SGD"),
        ],
    })
}

fn with(mut entry: Value, key: &str, value: Value) -> Value {
    entry[key] = value;
    entry
}

fn ledger(ops: &[(&str, Value)]) -> LedgerState {
    let mut state = LedgerState::default();
    let mut all: Vec<(String, Value)> = [
        "Liabilities:Card",
        "Assets:Bank",
        "Expenses:Coffee",
        "Expenses:Uncategorized",
    ]
    .iter()
    .map(|account| {
        (
            format!("open-{account}"),
            create(json!({ "type": "open", "date": "2026-01-01", "account": account })),
        )
    })
    .collect();
    all.extend(
        ops.iter()
            .map(|(id, body)| ((*id).to_owned(), body.clone())),
    );
    for (id, body) in all {
        let body = if body.get("op").is_some() {
            body
        } else {
            create(body)
        };
        state
            .commit(&id, op(body))
            .unwrap_or_else(|error| panic!("{id}: {error}"));
    }
    state
}

fn entry(value: Value) -> Entry {
    serde_json::from_value(value).unwrap()
}

fn run(state: &LedgerState, incoming: Value, source: Source) -> Match {
    run_with(state, incoming, source, &Settings::default(), &[])
}

fn run_with(
    state: &LedgerState,
    incoming: Value,
    source: Source,
    settings: &Settings,
    aliases: &[MerchantAlias],
) -> Match {
    match_entry(state, "new", &entry(incoming), source, settings, aliases)
}

fn merge(keep: &str, absorb: &str) -> Outcome {
    Outcome::Merge {
        keep: keep.into(),
        absorb: absorb.into(),
    }
}

fn hint(ids: &[&str]) -> Outcome {
    Outcome::CreateWithHint {
        possible_duplicate_of: ids.iter().map(|id| (*id).to_owned()).collect(),
    }
}

fn alias(pattern: &str, payee: &str) -> MerchantAlias {
    MerchantAlias {
        pattern: pattern.into(),
        payee: payee.into(),
        account: None,
    }
}

#[test]
fn merchant_normalization_is_deterministic_and_documented() {
    for (text, expected) in [
        ("SQ *BLUE BOTTLE", "blue bottle"),
        ("SQ*Blue  Bottle", "blue bottle"),
        ("sq * blue bottle", "blue bottle"),
        ("TST* Joe's Diner", "joes diner"),
        ("PAYPAL *EBAY INC", "ebay"),
        ("McDonald’s 1234 SINGAPORE", "mcdonalds"),
        ("STARBUCKS STORE #12345", "starbucks store"),
        ("AMAZON.COM*AB12CD", "amazon"),
        ("7-ELEVEN", "7 eleven"),
        ("GRAB*RIDE", "grab ride"),
        ("Square Market", "square market"),
        // Only noise: kept rather than emptied.
        ("The Co.", "the co"),
        ("Café Ünïcode", "café ünïcode"),
        ("  ", ""),
        ("", ""),
    ] {
        assert_eq!(normalize_merchant(text), expected, "{text:?}");
    }
}

#[test]
fn merchant_similarity_uses_tokens_and_trigrams() {
    for (a, b, low, high) in [
        ("SQ *BLUE BOTTLE", "Blue Bottle", 1.0, 1.0),
        ("Blue Bottle", "BLUE BOTTLE COFFEE", 0.6, 0.99),
        ("STARBUCKS STORE 12345", "Starbucks", 0.6, 0.99),
        ("McDonald's", "MCDONALDS 0042 SG", 1.0, 1.0),
        // A generic word or a bare brand is not enough for an automatic merge.
        ("Coffee", "BLUE BOTTLE COFFEE", 0.0, 0.59),
        ("Uber", "UBER *TRIP", 0.0, 0.59),
        ("Fictional Mart", "Blue Bottle", 0.0, 0.1),
        ("", "Blue Bottle", 0.0, 0.0),
    ] {
        let forward = similarity(a, b);
        assert_eq!(forward, similarity(b, a), "{a:?} / {b:?} is symmetric");
        assert!(
            (low..=high).contains(&forward),
            "{a:?} / {b:?}: {forward} not in {low}..={high}"
        );
    }
}

#[test]
fn hard_gates_and_scores_for_an_email_against_one_manual_entry() {
    let incoming = email("SQ *BLUE BOTTLE", "4.50", 0, "purchase");
    let card_reversed = vec![
        ("m", manual("*", "Blue Bottle", "4.50", 0)),
        (
            "r",
            json!({ "type": "reverse", "date": shift(1), "target": "m" }),
        ),
    ];
    let cases: Vec<(&str, Ops, Outcome)> = vec![
        (
            "same card, amount, day and merchant",
            vec![("m", manual("!", "Blue Bottle", "4.50", 0))],
            merge("m", "new"),
        ),
        (
            "a confirmed manual entry is kept as it is",
            vec![("m", manual("*", "Blue Bottle", "4.50", 0))],
            merge("m", "new"),
        ),
        (
            "one day apart still merges",
            vec![("m", manual("!", "Blue Bottle", "4.50", -1))],
            merge("m", "new"),
        ),
        (
            "two days apart is only a hint",
            vec![("m", manual("!", "Blue Bottle", "4.50", 2))],
            hint(&["m"]),
        ),
        (
            "three days apart is only a hint",
            vec![("m", manual("!", "Blue Bottle", "4.50", -3))],
            hint(&["m"]),
        ),
        (
            "four days apart never matches",
            vec![("m", manual("!", "Blue Bottle", "4.50", 4))],
            Outcome::Create,
        ),
        (
            "another source account never matches",
            vec![(
                "m",
                with(
                    manual("!", "Blue Bottle", "4.50", 0),
                    "postings",
                    json!([
                        posting("Expenses:Coffee", "4.50", "SGD"),
                        posting("Assets:Bank", "-4.50", "SGD")
                    ]),
                ),
            )],
            Outcome::Create,
        ),
        (
            "another currency never matches",
            vec![(
                "m",
                with(
                    manual("!", "Blue Bottle", "4.50", 0),
                    "postings",
                    json!([
                        posting("Expenses:Coffee", "4.50", "USD"),
                        posting("Liabilities:Card", "-4.50", "USD")
                    ]),
                ),
            )],
            Outcome::Create,
        ),
        (
            "the other direction never matches",
            vec![(
                "m",
                with(
                    manual("!", "Blue Bottle", "4.50", 0),
                    "postings",
                    json!([
                        posting("Expenses:Coffee", "-4.50", "SGD"),
                        posting("Liabilities:Card", "4.50", "SGD")
                    ]),
                ),
            )],
            Outcome::Create,
        ),
        (
            "an amount off by a cent never matches outside a hold",
            vec![("m", manual("!", "Blue Bottle", "4.51", 0))],
            Outcome::Create,
        ),
        (
            "the same amount written differently is exact",
            vec![("m", manual("!", "Blue Bottle", "4.5", 0))],
            merge("m", "new"),
        ),
        (
            "two postings on the card account are ambiguous",
            vec![(
                "m",
                with(
                    manual("!", "Blue Bottle", "4.50", 0),
                    "postings",
                    json!([
                        posting("Expenses:Coffee", "4.50", "SGD"),
                        posting("Liabilities:Card", "-2.25", "SGD"),
                        posting("Liabilities:Card", "-2.25", "SGD")
                    ]),
                ),
            )],
            Outcome::Create,
        ),
        (
            "a split purchase matches on its card posting",
            vec![(
                "m",
                with(
                    manual("!", "Blue Bottle", "4.50", 0),
                    "postings",
                    json!([
                        posting("Liabilities:Card", "-4.50", "SGD"),
                        posting("Expenses:Coffee", "3.00", "SGD"),
                        posting("Expenses:Uncategorized", "1.50", "SGD")
                    ]),
                ),
            )],
            merge("m", "new"),
        ),
        (
            "a weak merchant match is only a hint",
            vec![("m", manual("!", "Coffee", "4.50", 0))],
            hint(&["m"]),
        ),
        (
            "an unrelated merchant on the same day is still worth a hint",
            vec![("m", manual("!", "Fictional Mart", "4.50", 0))],
            hint(&["m"]),
        ),
        (
            "an unrelated merchant three days apart is not",
            vec![("m", manual("!", "Fictional Mart", "4.50", 3))],
            Outcome::Create,
        ),
        (
            "a manual draft with its own open hint is never merged",
            vec![(
                "m",
                with(
                    manual("!", "Blue Bottle", "4.50", 0),
                    "meta",
                    json!({ "possible_duplicate_of": "x" }),
                ),
            )],
            hint(&["m"]),
        ),
        (
            "a voided entry never matches",
            vec![
                ("m", manual("!", "Blue Bottle", "4.50", 0)),
                ("v", json!({ "op": "void", "target": "m" })),
            ],
            Outcome::Create,
        ),
        (
            "a reversed entry never matches",
            card_reversed,
            Outcome::Create,
        ),
        (
            "an entry already linked to an email is only a duplicate hint",
            vec![
                ("m", manual("!", "Blue Bottle", "4.50", 0)),
                ("e", email("SQ *BLUE BOTTLE", "4.50", 0, "purchase")),
                (
                    "x",
                    json!({ "op": "merge", "keep": "m", "absorb": "e", "auto": true }),
                ),
            ],
            hint(&["m"]),
        ),
    ];
    for (name, ops, expected) in cases {
        let state = ledger(&ops);
        let matched = run(&state, incoming.clone(), Source::Email);
        assert_eq!(matched.outcome, expected, "{name}: {matched:#?}");
    }
}

#[test]
fn both_arrival_orders_merge_the_email_into_the_manual_entry() {
    // Email first, then the device pushes the manual entry.
    let state = ledger(&[("e", email("SQ *BLUE BOTTLE", "4.50", 0, "purchase"))]);
    let matched = run(
        &state,
        manual("*", "Blue Bottle", "4.50", 0),
        Source::Device,
    );
    assert_eq!(matched.outcome, merge("new", "e"));
    assert_eq!(matched.candidates[0].relation, Relation::Absorb);
    assert!(matched.candidates[0].auto);

    // Manual first, then the email arrives.
    let state = ledger(&[("m", manual("*", "Blue Bottle", "4.50", 0))]);
    let matched = run(
        &state,
        email("SQ *BLUE BOTTLE", "4.50", 0, "purchase"),
        Source::Email,
    );
    assert_eq!(matched.outcome, merge("m", "new"));
    assert_eq!(matched.candidates[0].relation, Relation::Keep);

    // Committed through the matcher, both orders end in the same ledger.
    let mut exports = Vec::new();
    for order in [
        [
            (
                "e",
                email("SQ *BLUE BOTTLE", "4.50", 0, "purchase"),
                Source::Email,
            ),
            ("m", manual("*", "Blue Bottle", "4.50", 0), Source::Device),
        ],
        [
            ("m", manual("*", "Blue Bottle", "4.50", 0), Source::Device),
            (
                "e",
                email("SQ *BLUE BOTTLE", "4.50", 0, "purchase"),
                Source::Email,
            ),
        ],
    ] {
        let mut state = ledger(&[]);
        let mut merges = 0;
        for (id, body, source) in order {
            let request = Request {
                source,
                settings: Settings::default(),
                aliases: &[],
                merge_op_id: Some("merge-1"),
            };
            let matched = matcher::commit(&mut state, id, op(create(body)), &request).unwrap();
            merges += usize::from(matched.merge.is_some());
        }
        assert_eq!(merges, 1);
        assert_eq!(state.status("e"), Some(Status::Merged));
        let merges = state.merges();
        assert_eq!(merges.len(), 1);
        assert_eq!(
            (merges[0].keep.as_str(), merges[0].absorb.as_str()),
            ("m", "e")
        );
        assert!(merges[0].auto && merges[0].undoable);
        exports.push(state.ledger().unwrap().export());
    }
    assert_eq!(exports[0], exports[1]);
    assert!(
        exports[0].contains("auto_merged: \"true\""),
        "{}",
        exports[0]
    );
}

#[test]
fn two_identical_coffees_are_only_hinted() {
    let coffee = || email("SQ *BLUE BOTTLE", "4.50", 0, "purchase");
    // Two alerts, then one manual entry: either alert could be it.
    let state = ledger(&[("e1", coffee()), ("e2", coffee())]);
    let matched = run(
        &state,
        manual("*", "Blue Bottle", "4.50", 0),
        Source::Device,
    );
    assert_eq!(matched.outcome, hint(&["e1", "e2"]));
    assert!(matched.candidates.iter().all(|candidate| candidate.auto));

    // Two manual entries, then one alert.
    let state = ledger(&[
        ("m1", manual("!", "Blue Bottle", "4.50", 0)),
        ("m2", manual("!", "Blue Bottle", "4.50", 0)),
    ]);
    let matched = run(&state, coffee(), Source::Email);
    assert_eq!(matched.outcome, hint(&["m1", "m2"]));

    // A second identical alert looks like a copy of the first.
    let state = ledger(&[("e1", coffee())]);
    let matched = run(&state, coffee(), Source::Email);
    assert_eq!(matched.outcome, hint(&["e1"]));
    assert_eq!(matched.candidates[0].relation, Relation::Duplicate);

    // After one coffee auto-merged, the second alert could be its copy or the second
    // coffee, so the second manual entry is not merged automatically either.
    let state = ledger(&[
        ("m1", manual("*", "Blue Bottle", "4.50", 0)),
        ("e1", coffee()),
        (
            "x",
            json!({ "op": "merge", "keep": "m1", "absorb": "e1", "auto": true }),
        ),
        ("m2", manual("*", "Blue Bottle", "4.50", 0)),
    ]);
    let matched = run(&state, coffee(), Source::Email);
    assert_eq!(matched.outcome, hint(&["m1", "m2"]));
}

#[test]
fn a_stronger_candidate_does_not_win_over_a_weaker_one() {
    // The exactly-one rule counts every candidate worth a hint, not only automatic ones.
    let state = ledger(&[
        ("today", email("SQ *BLUE BOTTLE", "4.50", 0, "purchase")),
        ("earlier", email("SQ *BLUE BOTTLE", "4.50", -2, "purchase")),
    ]);
    let matched = run(
        &state,
        manual("*", "Blue Bottle", "4.50", 0),
        Source::Device,
    );
    assert_eq!(matched.outcome, hint(&["today", "earlier"]));
    assert!(matched.candidates[0].auto && !matched.candidates[1].auto);
    assert!(matched.candidates[0].score > matched.candidates[1].score);
}

#[test]
fn turning_auto_merge_off_gives_a_hint() {
    let state = ledger(&[("e", email("SQ *BLUE BOTTLE", "4.50", 0, "purchase"))]);
    let settings = Settings {
        auto_merge: false,
        ..Settings::default()
    };
    let matched = run_with(
        &state,
        manual("*", "Blue Bottle", "4.50", 0),
        Source::Device,
        &settings,
        &[],
    );
    assert_eq!(matched.outcome, hint(&["e"]));
}

#[test]
fn copies_of_one_alert_are_hinted_and_never_merged() {
    let alert = || email("SQ *BLUE BOTTLE", "4.50", 0, "purchase");
    for (name, ops, incoming, expected) in [
        (
            "a manual forward of a draft alert",
            vec![("e1", alert())],
            alert(),
            hint(&["e1"]),
        ),
        (
            "a copy dated one day later",
            vec![("e1", alert())],
            email("SQ *BLUE BOTTLE", "4.50", 1, "purchase"),
            hint(&["e1"]),
        ),
        (
            "a copy of an alert already merged and confirmed",
            vec![
                ("m", manual("*", "Blue Bottle", "4.50", 0)),
                ("e1", alert()),
                (
                    "x",
                    json!({ "op": "merge", "keep": "m", "absorb": "e1", "auto": true }),
                ),
            ],
            alert(),
            hint(&["m"]),
        ),
        (
            "a similar alert two days apart is another purchase",
            vec![("e1", alert())],
            email("SQ *BLUE BOTTLE", "4.50", 2, "purchase"),
            Outcome::Create,
        ),
        (
            "a different merchant is another purchase",
            vec![("e1", alert())],
            email("FICTIONAL MART", "4.50", 0, "purchase"),
            Outcome::Create,
        ),
    ] {
        let state = ledger(&ops);
        let matched = run(&state, incoming, Source::Email);
        assert_eq!(matched.outcome, expected, "{name}: {matched:#?}");
        assert!(matched.candidates.iter().all(|candidate| !candidate.auto));
    }
}

#[test]
fn a_hold_settles_automatically_only_through_a_known_alias() {
    let hold = |amount: &str| {
        with(
            email("UBER *TRIP", amount, 0, "auth_hold"),
            "payee",
            json!("Uber"),
        )
    };
    let settled = |amount: &str, days: i64| {
        with(
            email("UBER *TRIP", amount, days, "purchase"),
            "payee",
            json!("Uber"),
        )
    };
    let aliases = [alias("uber  *trip", "Uber")];
    for (name, ops, incoming, aliases, expected) in [
        (
            "a tip within 25% with an alias",
            vec![("h", hold("50.00"))],
            settled("57.50", 0),
            &aliases[..],
            merge("h", "new"),
        ),
        (
            "exactly 25% with an alias",
            vec![("h", hold("50.00"))],
            settled("62.50", 1),
            &aliases[..],
            merge("h", "new"),
        ),
        (
            "the same text without an alias is only a hint",
            vec![("h", hold("50.00"))],
            settled("57.50", 0),
            &[][..],
            hint(&["h"]),
        ),
        (
            "the same amount without an alias is only a hint",
            vec![("h", hold("50.00"))],
            settled("50.00", 0),
            &[][..],
            hint(&["h"]),
        ),
        (
            "two days later is only a hint",
            vec![("h", hold("50.00"))],
            settled("57.50", 2),
            &aliases[..],
            hint(&["h"]),
        ),
        (
            "more than 25% never matches",
            vec![("h", hold("50.00"))],
            settled("62.51", 0),
            &aliases[..],
            Outcome::Create,
        ),
        (
            "a confirmed hold cannot take a new amount",
            vec![
                ("m", manual("*", "Uber", "50.00", 0)),
                ("h", hold("50.00")),
                (
                    "x",
                    json!({ "op": "merge", "keep": "m", "absorb": "h", "auto": true }),
                ),
            ],
            settled("57.50", 0),
            &aliases[..],
            hint(&["m"]),
        ),
        (
            "a manual draft that absorbed a hold settles through the alias",
            vec![
                ("m", manual("!", "Uber", "50.00", 0)),
                ("h", hold("50.00")),
                (
                    "x",
                    json!({ "op": "merge", "keep": "m", "absorb": "h", "auto": true }),
                ),
            ],
            settled("57.50", 0),
            &aliases[..],
            merge("m", "new"),
        ),
        (
            "a second hold is only a hint",
            vec![("h", hold("50.00"))],
            hold("50.00"),
            &aliases[..],
            hint(&["h"]),
        ),
    ] {
        let state = ledger(&ops);
        let matched = run_with(
            &state,
            incoming,
            Source::Email,
            &Settings::default(),
            aliases,
        );
        assert_eq!(matched.outcome, expected, "{name}: {matched:#?}");
    }
}

#[test]
fn a_manual_entry_and_a_hold_need_the_exact_amount_to_merge() {
    let hold = email("SQ *BLUE BOTTLE", "50.00", 0, "auth_hold");
    let state = ledger(&[("h", hold.clone())]);
    let matched = run(
        &state,
        manual("*", "Blue Bottle", "57.50", 0),
        Source::Device,
    );
    assert_eq!(matched.outcome, hint(&["h"]));
    assert!(!matched.candidates[0].exact_amount);
    let matched = run(
        &state,
        manual("*", "Blue Bottle", "50.00", 0),
        Source::Device,
    );
    assert_eq!(matched.outcome, merge("new", "h"));

    let state = ledger(&[("m", manual("!", "Blue Bottle", "57.50", 0))]);
    let matched = run(&state, hold, Source::Email);
    assert_eq!(matched.outcome, hint(&["m"]));
}

#[test]
fn only_plain_entries_of_the_right_kind_are_matched() {
    let alert = email("SQ *BLUE BOTTLE", "4.50", 0, "purchase");
    let state = ledger(&[("e", alert.clone())]);
    for (name, incoming, source) in [
        (
            "a device entry carrying an email",
            alert.clone(),
            Source::Device,
        ),
        (
            "a device entry with its own hint",
            with(
                manual("!", "Blue Bottle", "4.50", 0),
                "meta",
                json!({ "possible_duplicate_of": "e" }),
            ),
            Source::Device,
        ),
        (
            "a manual entry reported as email",
            manual("!", "Blue Bottle", "4.50", 0),
            Source::Email,
        ),
        (
            "a confirmed entry reported as email",
            with(alert.clone(), "flag", json!("*")),
            Source::Email,
        ),
        (
            "a budget",
            json!({ "type": "budget", "date": DAY, "account": "Expenses:Coffee", "period": "monthly",
                    "amount": { "number": "80", "currency": "SGD" } }),
            Source::Device,
        ),
    ] {
        let matched = run(&state, incoming, source);
        assert_eq!(
            matched,
            Match {
                outcome: Outcome::Create,
                candidates: vec![],
                merge_rejected: None
            },
            "{name}"
        );
    }

    // A device entry only absorbs plain email drafts: not a confirmed email entry, and
    // not a manual draft that already absorbed a hold.
    let state = ledger(&[
        ("m", manual("!", "Blue Bottle", "4.50", 0)),
        ("h", email("SQ *BLUE BOTTLE", "4.50", 0, "auth_hold")),
        (
            "x",
            json!({ "op": "merge", "keep": "m", "absorb": "h", "auto": true }),
        ),
        ("c", with(alert.clone(), "flag", json!("*"))),
    ]);
    let matched = run(
        &state,
        manual("*", "Blue Bottle", "4.50", 0),
        Source::Device,
    );
    assert_eq!(matched.outcome, Outcome::Create);
}

#[test]
fn hints_are_capped_and_ordered_best_first() {
    let mut ops: Vec<(String, Value)> = (0..12)
        .map(|n| {
            (
                format!("e{n:02}"),
                email(
                    "SQ *BLUE BOTTLE",
                    "4.50",
                    if n % 2 == 0 { 0 } else { -2 },
                    "purchase",
                ),
            )
        })
        .collect();
    ops.reverse();
    let ops: Vec<(&str, Value)> = ops
        .iter()
        .map(|(id, body)| (id.as_str(), body.clone()))
        .collect();
    let state = ledger(&ops);
    let matched = run(
        &state,
        manual("*", "Blue Bottle", "4.50", 0),
        Source::Device,
    );
    let Outcome::CreateWithHint {
        possible_duplicate_of,
    } = &matched.outcome
    else {
        panic!("{matched:#?}");
    };
    assert_eq!(possible_duplicate_of.len(), MAX_HINTS);
    // Same-day alerts first, each group by id.
    assert_eq!(
        possible_duplicate_of,
        &[
            "e00", "e02", "e04", "e06", "e08", "e10", "e01", "e03", "e05", "e07"
        ]
    );
    assert_eq!(matched.candidates.len(), 12);
}

#[test]
fn commit_rewrites_hints_and_appends_the_automatic_merge() {
    let request = |source, merge_op_id| Request {
        source,
        settings: Settings::default(),
        aliases: &[],
        merge_op_id,
    };

    // A confirmed manual entry that may duplicate two alerts becomes a draft with a hint.
    let mut state = ledger(&[
        ("e1", email("SQ *BLUE BOTTLE", "4.50", 0, "purchase")),
        ("e2", email("SQ *BLUE BOTTLE", "4.50", 0, "purchase")),
    ]);
    let matched = matcher::commit(
        &mut state,
        "m",
        op(create(manual("*", "Blue Bottle", "4.50", 0))),
        &request(Source::Device, Some("merge-1")),
    )
    .unwrap();
    assert!(matched.merge.is_none());
    let Op::Create {
        entry: Entry::Transaction { flag, meta, .. },
    } = &matched.committed.op
    else {
        panic!("{:?}", matched.committed.op);
    };
    assert_eq!(*flag, Flag::Draft);
    assert_eq!(meta["possible_duplicate_of"], "e1,e2");
    assert_eq!(state.status("e1"), Some(Status::Active));

    // A single candidate: the create as submitted, then the merge.
    let mut state = ledger(&[("e", email("SQ *BLUE BOTTLE", "4.50", 0, "purchase"))]);
    let body = op(create(manual("*", "Blue Bottle", "4.50", 0)));
    let matched = matcher::commit(
        &mut state,
        "m",
        body.clone(),
        &request(Source::Device, Some("merge-1")),
    )
    .unwrap();
    assert_eq!(matched.committed.op, body);
    let (merge_id, merged) = matched.merge.unwrap();
    assert_eq!(merge_id, "merge-1");
    assert_eq!(
        merged.op,
        Op::Merge {
            keep: "m".into(),
            absorb: "e".into(),
            auto: true
        }
    );
    assert_eq!(
        merged.alias_changes,
        vec![(
            "SQ *BLUE BOTTLE".to_owned(),
            Some(crate::ops::Alias {
                payee: "Blue Bottle".into(),
                account: Some("Expenses:Coffee".into())
            })
        )]
    );
    // Undo forgets the alias and returns both entries.
    let undone = state
        .commit("u", op(json!({ "op": "unmerge", "merge_op": "merge-1" })))
        .unwrap();
    assert_eq!(
        undone.alias_changes,
        vec![("SQ *BLUE BOTTLE".to_owned(), None)]
    );
    assert_eq!(state.status("e"), Some(Status::Active));
    assert!(state.learned_aliases().is_empty());

    // Without a merge op id, or when the ledger rejects the merge, the entry gets a hint.
    for merge_op_id in [None, Some("e")] {
        let mut state = ledger(&[("e", email("SQ *BLUE BOTTLE", "4.50", 0, "purchase"))]);
        let matched = matcher::commit(
            &mut state,
            "m",
            op(create(manual("*", "Blue Bottle", "4.50", 0))),
            &request(Source::Device, merge_op_id),
        )
        .unwrap();
        assert!(matched.merge.is_none());
        assert_eq!(matched.matched.outcome, hint(&["e"]));
        assert!(matched.matched.merge_rejected.is_some());
        assert_eq!(state.status("e"), Some(Status::Active));
        assert!(state.merges().is_empty());
    }
}

#[test]
fn a_settle_rejected_by_a_balance_assertion_falls_back_to_a_hint() {
    let hold = with(
        email("UBER *TRIP", "50.00", 0, "auth_hold"),
        "payee",
        json!("Uber"),
    );
    // The settled alert was categorized, so it books to another counter-account.
    let settled = with(
        with(
            email("UBER *TRIP", "57.50", 0, "purchase"),
            "payee",
            json!("Uber"),
        ),
        "postings",
        json!([
            posting("Liabilities:Card", "-57.50", "SGD"),
            posting("Expenses:Coffee", "57.50", "SGD")
        ]),
    );
    // The assertion holds with both entries active, but not once the hold takes the
    // settled amount.
    let mut state = ledger(&[
        ("h", hold),
        (
            "b",
            json!({ "type": "balance", "date": shift(2), "account": "Expenses:Uncategorized",
                    "amount": { "number": "50.00", "currency": "SGD" } }),
        ),
    ]);
    let aliases = [alias("UBER *TRIP", "Uber")];
    let request = Request {
        source: Source::Email,
        settings: Settings::default(),
        aliases: &aliases,
        merge_op_id: Some("merge-1"),
    };
    let matched = matcher::commit(&mut state, "s", op(create(settled)), &request).unwrap();
    assert!(matched.merge.is_none());
    assert_eq!(matched.matched.outcome, hint(&["h"]));
    assert!(
        matched
            .matched
            .merge_rejected
            .as_deref()
            .is_some_and(|reason| reason.contains("balance")),
        "{:?}",
        matched.matched.merge_rejected
    );
    assert_eq!(state.status("s"), Some(Status::Active));
    assert_eq!(state.status("h"), Some(Status::Active));
    assert!(state.merges().is_empty());
}

#[test]
fn commit_leaves_the_state_alone_on_error_and_checks_settings() {
    let mut state = ledger(&[("e", email("SQ *BLUE BOTTLE", "4.50", 0, "purchase"))]);
    let unbalanced = with(
        manual("*", "Blue Bottle", "4.50", 0),
        "postings",
        json!([
            posting("Expenses:Coffee", "4.50", "SGD"),
            posting("Liabilities:Card", "-4.00", "SGD")
        ]),
    );
    let request = Request {
        source: Source::Device,
        settings: Settings::default(),
        aliases: &[],
        merge_op_id: Some("merge-1"),
    };
    let error = matcher::commit(&mut state, "m", op(create(unbalanced)), &request).unwrap_err();
    assert_eq!(error.code, ErrorCode::Invariant);
    assert!(state.entry("m").is_none());

    let bad = Request {
        settings: Settings {
            hint_threshold: 1.5,
            ..Settings::default()
        },
        ..request
    };
    let error = matcher::commit(
        &mut state,
        "m",
        op(create(manual("*", "Blue Bottle", "4.50", 0))),
        &bad,
    )
    .unwrap_err();
    assert_eq!(error.code, ErrorCode::Schema);

    // Ops other than create are committed as they are.
    let matched = matcher::commit(
        &mut state,
        "v",
        op(json!({ "op": "void", "target": "e" })),
        &request,
    )
    .unwrap();
    assert_eq!(matched.matched.outcome, Outcome::Create);
    assert_eq!(state.status("e"), Some(Status::Voided));
}

#[test]
fn the_match_serializes_with_its_outcome_inline() {
    let state = ledger(&[("e", email("SQ *BLUE BOTTLE", "4.50", 0, "purchase"))]);
    let matched = run(
        &state,
        manual("*", "Blue Bottle", "4.50", 0),
        Source::Device,
    );
    assert_eq!(
        serde_json::to_value(&matched).unwrap(),
        json!({
            "outcome": "merge", "keep": "new", "absorb": "e",
            "candidates": [{ "id": "e", "relation": "absorb", "score": 1.0, "exact_amount": true,
                             "days": 0, "merchant": 1.0, "via_alias": false, "auto": true }],
        })
    );
    assert_eq!(
        serde_json::to_value(Match {
            outcome: Outcome::Create,
            candidates: vec![],
            merge_rejected: None
        })
        .unwrap(),
        json!({ "outcome": "create", "candidates": [] })
    );
}
