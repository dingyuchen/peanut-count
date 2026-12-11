//! Random op sequences: whatever the core accepts must stay exportable, replay
//! identically from its canonical bodies, and undo merges exactly. Balance assertions
//! and closed accounts make ledger rules reject some otherwise allowed ops.

use chrono::{Days, NaiveDate};
use proptest::{prelude::*, strategy::ValueTree};
use serde_json::{Value, json};

use std::collections::{BTreeMap, BTreeSet};

use crate::{
    ledger::{Entry, Flag},
    ops::{ErrorCode, LearnedAlias, LedgerState, MergeInfo, Op, Status},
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
    /// With `at_keep`, a smart pick prefers drafts that keep a merge in effect.
    Amend {
        target: Pick,
        at_keep: bool,
        cents: u32,
        counter: usize,
        confirm: bool,
    },
    Void {
        target: Pick,
        at_keep: bool,
    },
    /// With `hold`, a smart pick keeps a draft and absorbs a hold: the merge that leaves
    /// `keep` an editable draft.
    Merge {
        keep: Pick,
        absorb: Pick,
        auto: bool,
        hold: bool,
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
    /// Asserts the card balance at `day`: the true balance when `exact`, else off by `skew`.
    Balance {
        day: u64,
        exact: bool,
        skew: u32,
    },
    Close {
        day: u64,
        account: usize,
    },
}

fn pick() -> impl Strategy<Value = Pick> {
    (prop::bool::weighted(0.8), any::<usize>()).prop_map(|(smart, index)| Pick { smart, index })
}

/// What a generated sequence stresses.
#[derive(Clone, Copy, Debug)]
enum Mode {
    /// The general mix, heavy on merge and unmerge.
    Plain,
    /// Also balance assertions and closes. They pin the ledger and make later merges
    /// rare, hence a mode of their own.
    Rules,
    /// Hold-absorb merges into drafts, which leave `keep` editable, then amends and voids
    /// of those keeps, with fewer unmerges to undo them first.
    Keeps,
}

fn action(mode: Mode) -> BoxedStrategy<Action> {
    let keeps = matches!(mode, Mode::Keeps);
    let (hold, at_keep, merge_hold) = if keeps {
        (0.6, 0.8, 0.8)
    } else {
        (0.3, 0.5, 0.3)
    };
    let unmerges = if keeps { 1 } else { 2 };
    let ops = prop_oneof![
        6 => (
            0..40_u64, any::<bool>(), 1..200_000_u32, 0..COUNTERS.len(), any::<bool>(),
            prop::bool::weighted(hold), 0..MERCHANTS.len(), any::<u8>(),
            prop::option::weighted(0.2, pick()),
        )
            .prop_map(|(day, draft, cents, counter, email, hold, merchant, tags, hint)| {
                Action::Create { day, draft, cents, counter, email, hold, merchant, tags, hint }
            }),
        2 => (pick(), prop::bool::weighted(at_keep), 1..200_000_u32, 0..COUNTERS.len(),
              prop::bool::weighted(0.3))
            .prop_map(|(target, at_keep, cents, counter, confirm)| {
                Action::Amend { target, at_keep, cents, counter, confirm }
            }),
        2 => (pick(), prop::bool::weighted(at_keep))
            .prop_map(|(target, at_keep)| Action::Void { target, at_keep }),
        4 => (pick(), pick(), any::<bool>(), prop::bool::weighted(merge_hold))
            .prop_map(|(keep, absorb, auto, hold)| Action::Merge { keep, absorb, auto, hold }),
        unmerges => pick().prop_map(Action::Unmerge),
        1 => pick().prop_map(Action::Dismiss),
        1 => (pick(), 0..10_u64).prop_map(|(target, days)| Action::Reverse { target, days }),
        1 => (0..40_u64, 0..2_usize, 0..PERIODS.len(), 1..100_000_u32)
            .prop_map(|(day, account, period, cents)| Action::Budget { day, account, period, cents }),
    ];
    if !matches!(mode, Mode::Rules) {
        return ops.boxed();
    }
    prop_oneof![
        17 => ops,
        2 => (0..60_u64, prop::bool::weighted(0.8), 1..1_000_u32)
            .prop_map(|(day, exact, skew)| Action::Balance { day, exact, skew }),
        1 => (20..70_u64, 0..COUNTERS.len())
            .prop_map(|(day, account)| Action::Close { day, account }),
    ]
    .boxed()
}

fn sequence(len: std::ops::Range<usize>) -> impl Strategy<Value = Vec<Action>> {
    prop_oneof![Just(Mode::Plain), Just(Mode::Rules), Just(Mode::Keeps)]
        .prop_flat_map(move |mode| prop::collection::vec(action(mode), len.clone()))
}

fn date(day: u64) -> String {
    let start = NaiveDate::from_ymd_opt(2026, 1, 1).unwrap();
    (start + Days::new(day)).to_string()
}

fn money(cents: u32) -> String {
    format!("{}.{:02}", cents / 100, cents % 100)
}

/// Signed cents of a two-decimal (or shorter) amount such as `-4.5`.
fn cents_of(number: &str) -> i64 {
    let (sign, digits) = number
        .strip_prefix('-')
        .map_or((1, number), |rest| (-1, rest));
    let (whole, fraction) = digits.split_once('.').unwrap_or((digits, ""));
    let fraction = format!("{fraction:0<2}");
    assert_eq!(fraction.len(), 2, "{number}");
    sign * (whole.parse::<i64>().unwrap() * 100 + fraction.parse::<i64>().unwrap())
}

fn signed_money(cents: i64) -> String {
    let sign = if cents < 0 { "-" } else { "" };
    let cents = cents.unsigned_abs();
    format!("{sign}{}.{:02}", cents / 100, cents % 100)
}

type Snapshot = (
    String,
    Vec<(String, Entry, Status)>,
    BTreeMap<String, LearnedAlias>,
    Vec<MergeInfo>,
);

fn snapshot(state: &LedgerState) -> Snapshot {
    (
        state.ledger().unwrap().export(),
        state
            .directives()
            .map(|(id, entry, status)| (id.to_owned(), entry.clone(), status))
            .collect(),
        state.learned_aliases(),
        state.merges(),
    )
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
    /// Accepted unmerges checked against a replay without ended merges.
    unmerges_checked: usize,
    /// Accepted voids that ended merges, checked the same way.
    voids_checked: usize,
    /// Op kinds the op rules allowed but a ledger rule rejected.
    ledger_rejections: BTreeSet<&'static str>,
    /// Entry types of accepted creates.
    created: BTreeSet<&'static str>,
    /// Entry types of accepted amends.
    amended: BTreeSet<&'static str>,
}

impl World {
    fn new() -> Self {
        let mut world = Self {
            state: LedgerState::default(),
            history: Vec::new(),
            next: 0,
            accepted: 0,
            unmerges_checked: 0,
            voids_checked: 0,
            ledger_rejections: BTreeSet::new(),
            created: BTreeSet::new(),
            amended: BTreeSet::new(),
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

    /// Like `select`, but with `at_keep` a smart pick takes a draft that keeps a merge in
    /// effect when there is one: the drafts a hold-absorb merge leaves behind. With
    /// `past_undo`, it prefers those whose latest merge can no longer be undone.
    fn select_at_keep(
        &self,
        pick: &Pick,
        at_keep: bool,
        past_undo: bool,
        suits: impl Fn(&Entry, Status) -> bool,
    ) -> String {
        // The latest merge in effect per keep decides whether Undo is still possible.
        let mut latest = BTreeMap::new();
        for merge in self.state.merges() {
            latest.insert(merge.keep, merge.undoable);
        }
        latest.retain(|keep, _| {
            self.state.status(keep) == Some(Status::Active)
                && matches!(
                    self.state.entry(keep),
                    Some(Entry::Transaction {
                        flag: Flag::Draft,
                        ..
                    })
                )
        });
        let stuck: Vec<_> = latest.iter().filter(|(_, undoable)| !**undoable).collect();
        let keeps: Vec<_> = if past_undo && !stuck.is_empty() {
            stuck.into_iter().map(|(keep, _)| keep).collect()
        } else {
            latest.keys().collect()
        };
        if pick.smart && at_keep && !keeps.is_empty() {
            return keeps[pick.index % keeps.len()].clone();
        }
        self.select(pick, suits)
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
                match &op {
                    Op::Create { entry } => {
                        self.created.insert(entry_type(entry));
                    }
                    Op::Amend { entry, .. } => {
                        self.amended.insert(entry_type(entry));
                    }
                    _ => {}
                }
                let ended_merges = committed.status_changes.len() > 1;
                self.history.push((id, committed.op));
                self.accepted += 1;
                match &op {
                    Op::Unmerge { .. } => {
                        self.check_without_ended_merges();
                        self.unmerges_checked += 1;
                    }
                    // A void of a keep past Undo ends its merges.
                    Op::Void { .. } if ended_merges => {
                        self.check_without_ended_merges();
                        self.voids_checked += 1;
                    }
                    _ => {}
                }
                true
            }
            Err(error) => {
                assert!(matches!(
                    error.code,
                    ErrorCode::Invariant | ErrorCode::StaleTarget | ErrorCode::Merged
                ));
                if self.state.clone().apply(&id, op.clone()).is_ok() {
                    self.ledger_rejections.insert(op.kind());
                }
                assert_eq!(self.state.ledger().unwrap().export(), before.0);
                assert_eq!(self.directives(), before.1);
                false
            }
        }
    }

    /// After an op that ends merges (an unmerge, or a void of a keep past Undo), the state
    /// is what the history would reach without any merge no longer in effect or its
    /// unmerge, and every op of that history is still accepted. All ended merges, not only
    /// this op's: a merge made after one may depend on it (a draft that absorbed a hold can
    /// itself be absorbed), and ended first.
    fn check_without_ended_merges(&self) {
        let in_effect: BTreeSet<_> = self
            .state
            .merges()
            .into_iter()
            .map(|merge| merge.merge_op)
            .collect();
        let ended = |id: &str| !in_effect.contains(id);
        let mut replayed = LedgerState::default();
        for (id, op) in &self.history {
            let skip = match op {
                Op::Merge { .. } => ended(id),
                Op::Unmerge { merge_op } => ended(merge_op),
                _ => false,
            };
            if skip {
                continue;
            }
            if let Err(error) = replayed.commit(id, op.clone()) {
                panic!("without ended merges, {id} is rejected: {error}");
            }
        }
        let (last, _) = self.history.last().unwrap();
        assert_eq!(snapshot(&replayed), snapshot(&self.state), "after {last}");
    }

    /// The card balance from transactions dated before `day`.
    fn card_balance(&self, day: u64) -> i64 {
        let before = date(day);
        let transactions = self
            .state
            .ledger()
            .unwrap()
            .report("transactions", Some("Liabilities:Card"))
            .unwrap();
        transactions
            .as_array()
            .unwrap()
            .iter()
            .filter(|transaction| transaction["date"].as_str().unwrap() < before.as_str())
            .flat_map(|transaction| transaction["postings"].as_array().unwrap())
            .filter(|posting| posting["account"] == "Liabilities:Card")
            .map(|posting| cents_of(posting["units"]["number"].as_str().unwrap()))
            .sum()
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
                at_keep,
                cents,
                counter,
                confirm,
            } => {
                let target = self.select_at_keep(target, *at_keep, false, |entry, status| {
                    draft(entry, status)
                        || (status == Status::Active && matches!(entry, Entry::Budget { .. }))
                });
                let entry = match self.state.entry(&target) {
                    Some(entry @ Entry::Budget { .. }) => {
                        let mut entry = serde_json::to_value(entry).unwrap();
                        entry["amount"]["number"] = json!(money(*cents));
                        entry
                    }
                    found => {
                        let mut entry = match found {
                            Some(entry @ Entry::Transaction { .. }) => {
                                serde_json::to_value(entry).unwrap()
                            }
                            _ => json!({
                                "type": "transaction", "date": "2026-01-05", "narration": "New"
                            }),
                        };
                        // Aimed at a keep, the amend models categorizing: it stays a draft.
                        let confirm = *confirm && !*at_keep;
                        entry["flag"] = json!(if confirm { "*" } else { "!" });
                        entry["postings"] = postings(*cents, *counter);
                        entry
                    }
                };
                json!({"op": "amend", "target": target, "entry": entry})
            }
            Action::Void { target, at_keep } => {
                let target = self.select_at_keep(target, *at_keep, true, draft);
                json!({"op": "void", "target": target})
            }
            Action::Dismiss(target) => {
                let target = self.select(target, |entry, status| {
                    let hinted = matches!(entry, Entry::Transaction { meta, .. }
                        if meta.contains_key("possible_duplicate_of"));
                    draft(entry, status) && hinted
                });
                json!({"op": "dismiss_duplicate", "target": target})
            }
            Action::Merge {
                keep,
                absorb,
                auto,
                hold,
            } => {
                let keep = self.select(keep, |entry, status| {
                    if *hold {
                        draft(entry, status)
                    } else {
                        status == Status::Active && transaction(entry)
                    }
                });
                let absorb = self.select(absorb, |entry, status| {
                    let email = matches!(entry, Entry::Transaction { meta, .. }
                        if meta.get("source").is_some_and(|source| source == "email"));
                    let is_hold = matches!(entry, Entry::Transaction { meta, .. }
                        if meta.get("kind").is_some_and(|kind| kind == "auth_hold"));
                    draft(entry, status) && email && (is_hold || !*hold)
                });
                json!({"op": "merge", "keep": keep, "absorb": absorb, "auto": auto})
            }
            Action::Unmerge(pick) => {
                let mut merges = self.state.merges();
                if merges.iter().any(|merge| merge.undoable) {
                    merges.retain(|merge| merge.undoable);
                }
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
            Action::Balance { day, exact, skew } => {
                let mut cents = self.card_balance(*day);
                if !exact {
                    cents += i64::from(*skew);
                }
                json!({"op": "create", "entry": {
                    "type": "balance", "date": date(*day), "account": "Liabilities:Card",
                    "amount": {"number": signed_money(cents), "currency": "SGD"},
                }})
            }
            Action::Close { day, account } => json!({"op": "create", "entry": {
                "type": "close", "date": date(*day), "account": COUNTERS[*account],
            }}),
        };
        self.commit(body);
    }
}

fn entry_type(entry: &Entry) -> &'static str {
    match serde_json::to_value(entry).unwrap()["type"]
        .as_str()
        .unwrap()
    {
        "open" => "open",
        "close" => "close",
        "commodity" => "commodity",
        "transaction" => "transaction",
        "balance" => "balance",
        "price" => "price",
        "reverse" => "reverse",
        "budget" => "budget",
        other => panic!("unknown entry type {other}"),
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
        actions in sequence(1..60),
    ) {
        run(&actions);
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(32))]

    #[test]
    #[ignore = "requires the upstream bean-check command on PATH"]
    fn beancount_accepts_random_op_sequences(
        actions in sequence(1..60),
    ) {
        let world = run(&actions);
        let export = world.state.ledger().unwrap().export();
        prop_assert!(bean_check(&export).is_ok(), "{:?}\n{export}", bean_check(&export));
    }
}

/// Guards against a generator that only produces rejections or misses a code path.
#[test]
fn generated_sequences_exercise_every_op_kind() {
    let mut runner = proptest::test_runner::TestRunner::deterministic();
    let mut kinds = BTreeSet::new();
    let mut created = BTreeSet::new();
    let mut amended = BTreeSet::new();
    let mut ledger_rejections = BTreeSet::new();
    let mut unmerges_checked = 0;
    let mut voids_checked = 0;
    for _ in 0..64 {
        let actions = sequence(40..60).new_tree(&mut runner).unwrap().current();
        let world = run(&actions);
        assert!(world.accepted > 5);
        for (_, op) in &world.history {
            kinds.insert(op.kind());
        }
        created.extend(world.created);
        amended.extend(world.amended);
        ledger_rejections.extend(world.ledger_rejections);
        unmerges_checked += world.unmerges_checked;
        voids_checked += world.voids_checked;
    }
    assert!(created.is_superset(&BTreeSet::from(["balance", "budget", "close", "reverse"])));
    assert_eq!(amended, BTreeSet::from(["budget", "transaction"]));
    // A balance assertion or closed account blocks ops the op rules allow, atomically.
    assert!(ledger_rejections.is_superset(&BTreeSet::from(["amend", "unmerge", "void"])));
    assert!(
        unmerges_checked >= 30,
        "{unmerges_checked} unmerges checked"
    );
    // A void of a draft keep past Undo ends its merges (19 in this run).
    assert!(voids_checked >= 10, "{voids_checked} voids checked");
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
