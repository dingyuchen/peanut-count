//! Random op sequences: whatever the core accepts must stay exportable, replay
//! identically from its canonical bodies, and undo merges exactly.

use chrono::{Days, NaiveDate};
use proptest::{prelude::*, strategy::ValueTree};
use serde_json::{Value, json};

use crate::{
    ledger::{Entry, Flag},
    ops::{ErrorCode, LedgerState, Op, Status},
    test_support::bean_check,
};

const COUNTERS: [&str; 4] = [
    "Expenses:Coffee",
    "Expenses:Food",
    "Expenses:Uncategorized",
    "Assets:Bank",
];
const MERCHANTS: [&str; 3] = ["SQ *BLUE BOTTLE", "GRAB* FOOD", "Café \"Zoë\" \\ Co"];
const PAYEES: [&str; 3] = ["Blue Bottle", "Grab", "Zoë's"];
const TAGS: [&str; 3] = ["coffee", "trip/2026", "a.b-c_d"];
const PERIODS: [&str; 5] = ["daily", "weekly", "monthly", "quarterly", "yearly"];

/// A pick from a candidate list: `smart` picks among targets that suit the op, otherwise
/// among all directives, which mostly exercises rejections.
#[derive(Clone, Debug)]
struct Pick {
    smart: bool,
    index: usize,
}

#[derive(Clone, Debug)]
enum Action {
    Create {
        day: u64,
        draft: bool,
        cents: u32,
        counter: usize,
        email: bool,
        hold: bool,
        merchant: usize,
        tags: u8,
        hint: Option<Pick>,
    },
    Amend {
        target: Pick,
        cents: u32,
        counter: usize,
        confirm: bool,
    },
    Void(Pick),
    Merge {
        keep: Pick,
        absorb: Pick,
        auto: bool,
    },
    Unmerge(Pick),
    Dismiss(Pick),
    Reverse {
        target: Pick,
        days: u64,
    },
    Budget {
        day: u64,
        account: usize,
        period: usize,
        cents: u32,
    },
}

fn pick() -> impl Strategy<Value = Pick> {
    (prop::bool::weighted(0.8), any::<usize>()).prop_map(|(smart, index)| Pick { smart, index })
}

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        6 => (
            0..40_u64, any::<bool>(), 1..200_000_u32, 0..COUNTERS.len(), any::<bool>(),
            prop::bool::weighted(0.3), 0..MERCHANTS.len(), any::<u8>(),
            prop::option::weighted(0.2, pick()),
        )
            .prop_map(|(day, draft, cents, counter, email, hold, merchant, tags, hint)| {
                Action::Create { day, draft, cents, counter, email, hold, merchant, tags, hint }
            }),
        2 => (pick(), 1..200_000_u32, 0..COUNTERS.len(), prop::bool::weighted(0.3))
            .prop_map(|(target, cents, counter, confirm)| {
                Action::Amend { target, cents, counter, confirm }
            }),
        2 => pick().prop_map(Action::Void),
        4 => (pick(), pick(), any::<bool>())
            .prop_map(|(keep, absorb, auto)| Action::Merge { keep, absorb, auto }),
        2 => pick().prop_map(Action::Unmerge),
        1 => pick().prop_map(Action::Dismiss),
        1 => (pick(), 0..10_u64).prop_map(|(target, days)| Action::Reverse { target, days }),
        1 => (0..40_u64, 0..2_usize, 0..PERIODS.len(), 1..100_000_u32)
            .prop_map(|(day, account, period, cents)| Action::Budget { day, account, period, cents }),
    ]
}

fn date(day: u64) -> String {
    let start = NaiveDate::from_ymd_opt(2026, 1, 1).unwrap();
    (start + Days::new(day)).to_string()
}

fn money(cents: u32) -> String {
    format!("{}.{:02}", cents / 100, cents % 100)
}

fn postings(cents: u32, counter: usize) -> Value {
    let amount = money(cents);
    json!([
        {"account": "Liabilities:Card", "units": {"number": format!("-{amount}"), "currency": "SGD"}},
        {"account": COUNTERS[counter], "units": {"number": amount, "currency": "SGD"}},
    ])
}

struct World {
    state: LedgerState,
    /// Accepted ops with their canonical bodies, in commit order.
    history: Vec<(String, Op)>,
    next: usize,
    accepted: usize,
}

impl World {
    fn new() -> Self {
        let mut world = Self {
            state: LedgerState::default(),
            history: Vec::new(),
            next: 0,
            accepted: 0,
        };
        for account in ["Liabilities:Card", "Assets:Bank"]
            .into_iter()
            .chain(COUNTERS.into_iter().take(3))
        {
            let open = json!({
                "type": "open", "date": "2026-01-01", "account": account, "currencies": ["SGD"]
            });
            assert!(world.commit(json!({"op": "create", "entry": open})));
        }
        world
    }

    fn directives(&self) -> Vec<(String, Entry, Status)> {
        self.state
            .directives()
            .map(|(id, entry, status)| (id.to_owned(), entry.clone(), status))
            .collect()
    }

    fn select(&self, pick: &Pick, suits: impl Fn(&Entry, Status) -> bool) -> String {
        let all = self.directives();
        let candidates: Vec<_> = if pick.smart {
            all.iter()
                .filter(|(_, entry, status)| suits(entry, *status))
                .collect()
        } else {
            all.iter().collect()
        };
        candidates
            .get(pick.index % candidates.len().max(1))
            .map_or_else(|| "missing".to_owned(), |(id, _, _)| id.clone())
    }

    fn commit(&mut self, body: Value) -> bool {
        self.next += 1;
        let id = format!("op-{:03}", self.next);
        let op = Op::from_body(body).expect("generated bodies are well-formed");
        let before = (self.state.ledger().unwrap().export(), self.directives());
        match self.state.commit(&id, op.clone()) {
            Ok(committed) => {
                if matches!(op, Op::Merge { .. }) {
                    // Undoing a merge right away restores the exact earlier state.
                    let mut undo = self.state.clone();
                    undo.commit(
                        "undo",
                        Op::Unmerge {
                            merge_op: id.clone(),
                        },
                    )
                    .expect("an untouched merge can be undone");
                    assert_eq!(undo.ledger().unwrap().export(), before.0);
                    let after: Vec<_> = undo
                        .directives()
                        .map(|(id, entry, status)| (id.to_owned(), entry.clone(), status))
                        .collect();
                    assert_eq!(after, before.1);
                }
                self.history.push((id, committed.op));
                self.accepted += 1;
                true
            }
            Err(error) => {
                assert!(matches!(
                    error.code,
                    ErrorCode::Invariant | ErrorCode::StaleTarget | ErrorCode::Merged
                ));
                assert_eq!(self.state.ledger().unwrap().export(), before.0);
                assert_eq!(self.directives(), before.1);
                false
            }
        }
    }

    fn act(&mut self, action: &Action) {
        let transaction = |entry: &Entry| matches!(entry, Entry::Transaction { .. });
        let draft = |entry: &Entry, status| {
            status == Status::Active
                && matches!(
                    entry,
                    Entry::Transaction {
                        flag: Flag::Draft,
                        ..
                    }
                )
        };
        let body = match action {
            Action::Create {
                day,
                draft,
                cents,
                counter,
                email,
                hold,
                merchant,
                tags,
                hint,
            } => {
                let n = self.next + 1;
                let mut entry = json!({
                    "type": "transaction", "date": date(*day), "narration": "Purchase",
                    "postings": postings(*cents, *counter),
                });
                if *email {
                    entry["flag"] = json!("!");
                    entry["payee"] = json!(MERCHANTS[*merchant]);
                    entry["links"] = json!([format!("email-{n}")]);
                    entry["meta"] = json!({
                        "source": "email", "bank_merchant": MERCHANTS[*merchant],
                        "email_fingerprint": format!("fp{n}"), "card_last4": "4242",
                        "kind": if *hold { "auth_hold" } else { "purchase" },
                    });
                } else {
                    entry["flag"] = json!(if *draft { "!" } else { "*" });
                    entry["payee"] = json!(PAYEES[*merchant]);
                    let chosen: Vec<_> = (0..TAGS.len())
                        .filter(|bit| tags & (1 << bit) != 0)
                        .map(|bit| TAGS[bit])
                        .collect();
                    entry["tags"] = json!(chosen);
                    if let Some(hint) = hint {
                        let other = self.select(hint, |entry, _| transaction(entry));
                        entry["flag"] = json!("!");
                        entry["meta"] = json!({"possible_duplicate_of": other});
                    }
                }
                json!({"op": "create", "entry": entry})
            }
            Action::Amend {
                target,
                cents,
                counter,
                confirm,
            } => {
                let target = self.select(target, draft);
                let mut entry = match self.state.entry(&target) {
                    Some(entry @ Entry::Transaction { .. }) => serde_json::to_value(entry).unwrap(),
                    _ => json!({"type": "transaction", "date": "2026-01-05", "narration": "New"}),
                };
                entry["flag"] = json!(if *confirm { "*" } else { "!" });
                entry["postings"] = postings(*cents, *counter);
                json!({"op": "amend", "target": target, "entry": entry})
            }
            Action::Void(target) => json!({"op": "void", "target": self.select(target, draft)}),
            Action::Dismiss(target) => {
                let target = self.select(target, |entry, status| {
                    let hinted = matches!(entry, Entry::Transaction { meta, .. }
                        if meta.contains_key("possible_duplicate_of"));
                    draft(entry, status) && hinted
                });
                json!({"op": "dismiss_duplicate", "target": target})
            }
            Action::Merge { keep, absorb, auto } => {
                let keep = self.select(keep, |entry, status| {
                    status == Status::Active && transaction(entry)
                });
                let absorb = self.select(absorb, |entry, status| {
                    let email = matches!(entry, Entry::Transaction { meta, .. }
                        if meta.get("source").is_some_and(|source| source == "email"));
                    draft(entry, status) && email
                });
                json!({"op": "merge", "keep": keep, "absorb": absorb, "auto": auto})
            }
            Action::Unmerge(pick) => {
                let merges = self.state.merges();
                let merge_op = if pick.smart && !merges.is_empty() {
                    merges[pick.index % merges.len()].merge_op.clone()
                } else {
                    self.history
                        .get(pick.index % self.history.len().max(1))
                        .map_or_else(|| "missing".to_owned(), |(id, _)| id.clone())
                };
                json!({"op": "unmerge", "merge_op": merge_op})
            }
            Action::Reverse { target, days } => {
                let target = self.select(target, |entry, status| {
                    status == Status::Active
                        && matches!(
                            entry,
                            Entry::Transaction {
                                flag: Flag::Cleared,
                                ..
                            }
                        )
                });
                let entry = json!({"type": "reverse", "date": date(40 + days), "target": target});
                json!({"op": "create", "entry": entry})
            }
            Action::Budget {
                day,
                account,
                period,
                cents,
            } => json!({"op": "create", "entry": {
                "type": "budget", "date": date(*day), "account": COUNTERS[*account],
                "period": PERIODS[*period],
                "amount": {"number": money(*cents), "currency": "SGD"},
            }}),
        };
        self.commit(body);
    }
}

fn run(actions: &[Action]) -> World {
    let mut world = World::new();
    for action in actions {
        world.act(action);
    }
    let ledger = world.state.ledger().unwrap();
    ledger.validate_export().unwrap();
    for (id, _, status) in world.directives() {
        assert_eq!(
            ledger.canonical_entry(&id).is_ok(),
            status == Status::Active,
            "{id} is {status:?}"
        );
    }
    // Canonical bodies replay to the same state through their JSON form.
    let replayed = LedgerState::replay(world.history.iter().map(|(id, op)| {
        let text = serde_json::to_string(op).unwrap();
        (id.clone(), Op::from_json(&text).unwrap())
    }))
    .unwrap();
    assert_eq!(replayed.ledger().unwrap().export(), ledger.export());
    let directives: Vec<_> = replayed
        .directives()
        .map(|(id, entry, status)| (id.to_owned(), entry.clone(), status))
        .collect();
    assert_eq!(directives, world.directives());
    assert_eq!(replayed.learned_aliases(), world.state.learned_aliases());
    assert_eq!(replayed.merges(), world.state.merges());
    world
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(256))]

    #[test]
    fn accepted_op_sequences_stay_exportable_and_replay_exactly(
        actions in prop::collection::vec(action(), 1..60),
    ) {
        run(&actions);
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(32))]

    #[test]
    #[ignore = "requires the upstream bean-check command on PATH"]
    fn beancount_accepts_random_op_sequences(
        actions in prop::collection::vec(action(), 1..60),
    ) {
        let world = run(&actions);
        let export = world.state.ledger().unwrap().export();
        prop_assert!(bean_check(&export).is_ok(), "{:?}\n{export}", bean_check(&export));
    }
}

/// Guards against a generator that only produces rejections.
#[test]
fn generated_sequences_exercise_every_op_kind() {
    let mut runner = proptest::test_runner::TestRunner::deterministic();
    let mut kinds = std::collections::BTreeSet::new();
    for _ in 0..64 {
        let actions = prop::collection::vec(action(), 40..60)
            .new_tree(&mut runner)
            .unwrap()
            .current();
        let world = run(&actions);
        assert!(world.accepted > 5);
        for (_, op) in &world.history {
            kinds.insert(op.kind());
        }
    }
    assert_eq!(
        kinds.into_iter().collect::<Vec<_>>(),
        [
            "amend",
            "create",
            "dismiss_duplicate",
            "merge",
            "unmerge",
            "void"
        ]
    );
}
