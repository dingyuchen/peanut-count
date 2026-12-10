//! Candidate matcher (PLAN §7): decides whether an incoming transaction is committed as
//! is, merged with exactly one existing entry, or committed as a draft with a duplicate
//! hint. The Durable Object runs it on both arrival orders: on email intake and on every
//! device push. `OPS.md` ("Matcher") is the contract.
//!
//! The matcher never hides a purchase on a guess. A merge needs exactly one candidate,
//! and that candidate must clear every automatic criterion; anything less is a hint.

use std::{
    cmp::Ordering,
    collections::{BTreeMap, BTreeSet, HashSet},
};

use bigdecimal::{BigDecimal as Decimal, Signed, ToPrimitive, Zero};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::{
    email::{MerchantAlias, lookup_key},
    ledger::{Entry, Flag, Posting},
    ops::{
        Committed, KIND_AUTH_HOLD, LedgerState, META_BANK_MERCHANT, META_KIND,
        META_POSSIBLE_DUPLICATE_OF, META_SOURCE, Op, OpError, SOURCE_EMAIL, Status,
    },
};

/// Dates further apart than this never match.
pub const MAX_DAYS: u32 = 3;
/// An automatic merge needs the dates within this many days.
pub const AUTO_DAYS: u32 = 1;
/// At most this many ids go into a `possible_duplicate_of` hint, best first.
pub const MAX_HINTS: usize = 10;
/// The counter-account the email pipeline falls back to.
pub const UNCATEGORIZED: &str = "Expenses:Uncategorized";
/// Similarity given to a merchant name whose tokens all appear in the other name.
pub const CONTAINED: f64 = 0.8;
/// The most similarity two names with different reference numbers can have.
pub const DIFFERENT_REFERENCES: f64 = 0.5;
/// The last four digits of the card an email alert names.
const META_CARD_LAST4: &str = "card_last4";
/// The template or model that read an email alert.
const META_EXTRACTOR_ID: &str = "extractor_id";

/// Where the incoming op came from.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    /// The email pipeline: the entry is an email-sourced draft.
    Email,
    /// A device push: the entry is a manual entry.
    Device,
}

/// Per-user matcher settings.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Settings {
    /// Merge automatically when exactly one candidate clears the automatic criteria.
    /// When false, that candidate is reported as a hint instead.
    pub auto_merge: bool,
    /// Merchant similarity an automatic merge needs, unless the merchants match through
    /// a learned alias.
    pub merchant_threshold: f64,
    /// Score from which a candidate is reported in `possible_duplicate_of`.
    pub hint_threshold: f64,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            auto_merge: true,
            merchant_threshold: 0.6,
            hint_threshold: 0.6,
        }
    }
}

impl Settings {
    pub fn validate(&self) -> Result<(), OpError> {
        for (name, value) in [
            ("merchant_threshold", self.merchant_threshold),
            ("hint_threshold", self.hint_threshold),
        ] {
            if !(0.0..=1.0).contains(&value) {
                return Err(OpError::schema(format!("{name} must be between 0 and 1")));
            }
        }
        Ok(())
    }
}

/// How a candidate relates to the incoming entry.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Relation {
    /// A manual entry not linked to an email. It would keep the incoming email.
    Keep,
    /// An email draft. The incoming manual entry would keep it.
    Absorb,
    /// A card hold (`kind: auth_hold`). It would keep the incoming settled email, which
    /// replaces the hold amount.
    Settle,
    /// An entry that already carries an email: the incoming email may be another copy of
    /// it, such as a manual forward of an alert that was also auto-forwarded. Never merged.
    Duplicate,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Candidate {
    pub id: String,
    pub relation: Relation,
    /// `0.5 × amount + 0.3 × merchant + 0.2 × date`, rounded to three decimals.
    pub score: f64,
    pub exact_amount: bool,
    pub days: u32,
    /// Merchant similarity in `[0, 1]`, rounded to three decimals. 1 when `via_alias`.
    pub merchant: f64,
    pub via_alias: bool,
    /// The candidate clears the automatic criteria on its own.
    pub auto: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum Outcome {
    Create,
    Merge { keep: String, absorb: String },
    CreateWithHint { possible_duplicate_of: Vec<String> },
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Match {
    #[serde(flatten)]
    pub outcome: Outcome,
    /// Every candidate that was considered a possible match, best first.
    pub candidates: Vec<Candidate>,
    /// Why a chosen merge could not be committed, in which case `outcome` is the hint
    /// that was committed instead.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merge_rejected: Option<String>,
}

impl Match {
    fn create() -> Self {
        Self {
            outcome: Outcome::Create,
            candidates: Vec::new(),
            merge_rejected: None,
        }
    }
}

/// Matches `entry`, about to be created as directive `id`, against the active entries
/// of `state`. Pure: the state is not changed.
pub fn match_entry(
    state: &LedgerState,
    id: &str,
    entry: &Entry,
    source: Source,
    settings: &Settings,
    aliases: &[MerchantAlias],
) -> Match {
    let Some(incoming) = Side::of(entry) else {
        return Match::create();
    };
    let eligible = match source {
        Source::Email => incoming.email() && incoming.flag == Flag::Draft,
        // Device entries that carry an email or a hint of their own are left alone.
        Source::Device => !incoming.linked() && !incoming.hinted(),
    };
    if !eligible || state.entry(id).is_some() {
        return Match::create();
    }
    let reversed: HashSet<&str> = state
        .directives()
        .filter(|(_, _, status)| *status == Status::Active)
        .filter_map(|(_, entry, _)| match entry {
            Entry::Reverse { target, .. } => Some(target.as_str()),
            _ => None,
        })
        .collect();
    let keeps: HashSet<String> = match source {
        Source::Device => state.merges().into_iter().map(|merge| merge.keep).collect(),
        Source::Email => HashSet::new(),
    };

    let mut candidates = Vec::new();
    for (other_id, other_entry, status) in state.directives() {
        // A hint lists ids separated by commas, so an id containing one cannot be named.
        if status != Status::Active || other_id == id || other_id.contains(',') {
            continue;
        }
        let Some(other) = Side::of(other_entry) else {
            continue;
        };
        if days_between(incoming.date, other.date) > MAX_DAYS {
            continue;
        }
        // Alerts for different cards of one account are different purchases.
        if let (Some(mine), Some(theirs)) =
            (incoming.meta(META_CARD_LAST4), other.meta(META_CARD_LAST4))
            && mine != theirs
        {
            continue;
        }
        let (relation, email, manual) = match source {
            Source::Email => {
                if reversed.contains(other_id) {
                    continue;
                }
                let relation = if !other.linked() {
                    Relation::Keep
                } else if other.hold() && !incoming.hold() {
                    Relation::Settle
                } else {
                    Relation::Duplicate
                };
                (relation, &incoming, &other)
            }
            Source::Device => {
                // Only a plain email draft can be absorbed. A draft that already keeps a
                // merge (a manual entry that absorbed a hold) is someone's manual entry.
                if !other.email() || other.flag != Flag::Draft || keeps.contains(other_id) {
                    continue;
                }
                (Relation::Absorb, &other, &incoming)
            }
        };
        if let Some(candidate) = score(other_id, relation, email, manual, settings, aliases) {
            candidates.push(candidate);
        }
    }
    candidates.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(Ordering::Equal)
            .then_with(|| a.id.cmp(&b.id))
    });

    let outcome = match candidates.as_slice() {
        [] => Outcome::Create,
        [only] if only.auto && settings.auto_merge => {
            let (keep, absorb) = match only.relation {
                Relation::Absorb => (id.to_owned(), only.id.clone()),
                _ => (only.id.clone(), id.to_owned()),
            };
            Outcome::Merge { keep, absorb }
        }
        _ => Outcome::CreateWithHint {
            possible_duplicate_of: hint_ids(&candidates),
        },
    };
    Match {
        outcome,
        candidates,
        merge_rejected: None,
    }
}

fn hint_ids(candidates: &[Candidate]) -> Vec<String> {
    candidates
        .iter()
        .take(MAX_HINTS)
        .map(|candidate| candidate.id.clone())
        .collect()
}

/// Scores one candidate. `email` is the email side of the pair, whose first posting names
/// the source account, and `manual` the other side. For an `Absorb` candidate the
/// candidate is the email side; otherwise it is the manual side.
fn score(
    id: &str,
    relation: Relation,
    email: &Side,
    manual: &Side,
    settings: &Settings,
    aliases: &[MerchantAlias],
) -> Option<Candidate> {
    let (email_amount, manual_amount) = money(email, manual)?;
    let (candidate, incoming) = match relation {
        Relation::Absorb => ((email, &email_amount), (manual, &manual_amount)),
        _ => ((manual, &manual_amount), (email, &email_amount)),
    };
    // The hold side sets the tolerance. When both are holds, the earlier one does.
    let hold = if candidate.0.hold() {
        Some(candidate.1)
    } else if incoming.0.hold() {
        Some(incoming.1)
    } else {
        None
    };
    let (exact_amount, amount) = amount_score(&email_amount, &manual_amount, hold)?;
    let days = days_between(email.date, manual.date);
    let via_alias = via_alias(email, manual, aliases);
    // Two email entries compare the bank's own texts. Their payees may both come from
    // the alias table, which can file different merchants under one payee. A hold and
    // its settlement, or two copies of one alert, carry one bank descriptor, so a name
    // contained in the other (`SHELL` in `SHELL CAFE`) does not count.
    let both_emails = matches!(relation, Relation::Settle | Relation::Duplicate);
    let direct = if both_emails {
        descriptor_similarity(merchant_text(email), merchant_text(manual))
    } else {
        let others = names(manual);
        names(email)
            .into_iter()
            .flat_map(|a| others.iter().map(move |b| similarity(a, b)))
            .fold(0.0, f64::max)
    };
    let direct = round(direct);
    // A learned alias makes a pair worth a hint whatever the texts say.
    let merchant = if via_alias { 1.0 } else { direct };
    let date = 1.0 - f64::from(days) / f64::from(MAX_DAYS + 1);
    let score = round(0.5 * amount + 0.3 * merchant + 0.2 * date);
    let similar = direct >= settings.merchant_threshold;
    let near = days <= AUTO_DAYS;
    let other = candidate.0;
    // A candidate with an open review of its own is never merged automatically.
    let auto = !other.hinted()
        && near
        && match relation {
            Relation::Keep | Relation::Absorb => exact_amount && (via_alias || similar),
            // A hold settles only at a merchant the user has named before (an alias for
            // the settled alert's text) whose text matches the hold's directly. A
            // confirmed hold's amount is final, so only a draft hold takes a new one.
            Relation::Settle => {
                known_merchant(incoming.0, aliases)
                    && similar
                    && (exact_amount || other.flag == Flag::Draft)
            }
            Relation::Duplicate => false,
        };
    let included = match relation {
        // Another copy of an alert: the same card, amount, date, bank text and template.
        Relation::Duplicate => days == 0 && similar && same_template(email, manual),
        _ => auto || score >= settings.hint_threshold,
    };
    included.then(|| Candidate {
        id: id.to_owned(),
        relation,
        score,
        exact_amount,
        days,
        merchant,
        via_alias,
        auto,
    })
}

/// The bank's merchant text of an email entry, or its payee (or narration) without one.
fn merchant_text<'a>(side: &Side<'a>) -> &'a str {
    side.bank_merchant().unwrap_or_else(|| names(side)[0])
}

/// True when a learned alias names this side's bank text.
fn known_merchant(side: &Side, aliases: &[MerchantAlias]) -> bool {
    side.bank_merchant().is_some_and(|text| {
        let key = lookup_key(text);
        aliases
            .iter()
            .any(|alias| lookup_key(&alias.pattern) == key)
    })
}

/// Copies of one alert were read by one template, in any version of it: `extractor_id`
/// is `template:<issuer>:v<n>`, compared without the `:v<n>`. Unknown on either side
/// passes.
fn same_template(a: &Side, b: &Side) -> bool {
    match (a.meta(META_EXTRACTOR_ID), b.meta(META_EXTRACTOR_ID)) {
        (Some(a), Some(b)) => template_family(a) == template_family(b),
        _ => true,
    }
}

/// An extractor id without a trailing version segment (`:v` and digits).
fn template_family(id: &str) -> &str {
    match id.rsplit_once(':') {
        Some((family, version))
            if version.len() > 1
                && version.starts_with('v')
                && version[1..].bytes().all(|byte| byte.is_ascii_digit()) =>
        {
            family
        }
        _ => id,
    }
}

/// The source-account amounts of the pair: the email side's first posting (the email
/// pipeline lists the source posting first) and the other side's single posting on that
/// account. A manual entry that absorbed an email keeps its own posting order, so the
/// other side is found by account, not position. Both postings must be plain, nonzero,
/// in one currency and move money in the same direction.
fn money(email: &Side, other: &Side) -> Option<(Decimal, Decimal)> {
    let source = email.postings.first().filter(|posting| plain(posting))?;
    let mut on_account = other
        .postings
        .iter()
        .filter(|posting| posting.account == source.account);
    let theirs = match (on_account.next(), on_account.next()) {
        (Some(posting), None) if plain(posting) => posting,
        _ => return None,
    };
    if source.units.currency != theirs.units.currency {
        return None;
    }
    let mine = source.units.parse().ok()?;
    let theirs = theirs.units.parse().ok()?;
    if mine.is_zero() || theirs.is_zero() || mine.signum() != theirs.signum() {
        return None;
    }
    Some((mine.abs(), theirs.abs()))
}

fn plain(posting: &Posting) -> bool {
    posting.cost.is_none() && posting.price.is_none() && !posting.sell && posting.lot.is_none()
}

/// `(exact, score)`. Amounts must be equal, except that a hold allows ±25% of the hold
/// amount (tips, fuel pre-authorizations).
fn amount_score(a: &Decimal, b: &Decimal, hold: Option<&Decimal>) -> Option<(bool, f64)> {
    if a == b {
        return Some((true, 1.0));
    }
    let hold = hold?;
    let difference = (a - b).abs();
    if difference.clone() * Decimal::from(4) > *hold {
        return None;
    }
    let ratio = (difference / hold).to_f64().unwrap_or(0.25);
    Some((false, 1.0 - 2.0 * ratio))
}

fn days_between(a: NaiveDate, b: NaiveDate) -> u32 {
    u32::try_from((a - b).num_days().unsigned_abs()).unwrap_or(u32::MAX)
}

fn round(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

/// The texts that name a side's merchant: its payee (or narration when it has none) and
/// the bank's merchant text.
fn names<'a>(side: &Side<'a>) -> Vec<&'a str> {
    let mut names = Vec::new();
    match side.payee.filter(|payee| !payee.trim().is_empty()) {
        Some(payee) => names.push(payee),
        None => names.push(side.narration),
    }
    names.extend(side.bank_merchant());
    names
}

/// True when a learned alias links the two merchants: the alias for one side's bank
/// merchant text names the other side's payee, or both texts have aliases to one payee.
fn via_alias(a: &Side, b: &Side, aliases: &[MerchantAlias]) -> bool {
    let alias_payees = |side: &Side| -> BTreeSet<String> {
        let Some(text) = side.bank_merchant() else {
            return BTreeSet::new();
        };
        let key = lookup_key(text);
        aliases
            .iter()
            .filter(|alias| lookup_key(&alias.pattern) == key)
            .map(|alias| normalize_merchant(&alias.payee))
            .filter(|payee| !payee.is_empty())
            .collect()
    };
    let payee = |side: &Side| side.payee.map(normalize_merchant).filter(|p| !p.is_empty());
    let (a_aliases, b_aliases) = (alias_payees(a), alias_payees(b));
    let linked = |aliases: &BTreeSet<String>, payee: Option<String>, others: &BTreeSet<String>| {
        aliases
            .iter()
            .any(|alias| payee.as_ref() == Some(alias) || others.contains(alias))
    };
    linked(&a_aliases, payee(b), &b_aliases) || linked(&b_aliases, payee(a), &a_aliases)
}

/// Card-processor prefixes that come before the merchant's own name, as in
/// `SQ *BLUE BOTTLE`. Stripped only when followed by `*`.
const PROCESSOR_PREFIXES: &[&str] = &[
    "sq", "tst", "sp", "pp", "paypal", "iz", "izettle", "zettle", "sumup", "pos",
];
/// Words that name a kind of business, not a business. A name made only of these is
/// never "contained" in a longer one: `Coffee` is not `FAMOUS COFFEE HOUSE`.
const GENERIC_TOKENS: &[&str] = &[
    "bakery",
    "bar",
    "bistro",
    "cafe",
    "café",
    "canteen",
    "coffee",
    "court",
    "deli",
    "diner",
    "drinks",
    "food",
    "foods",
    "fuel",
    "grocery",
    "hotel",
    "kitchen",
    "lunch",
    "market",
    "mart",
    "minimart",
    "parking",
    "petrol",
    "pharmacy",
    "pub",
    "restaurant",
    "shop",
    "station",
    "store",
    "supermarket",
    "taxi",
    "tea",
    "toll",
    "transport",
];
/// Tokens that never identify a merchant: legal forms, web suffixes and the countries
/// that banks append to SG and US alerts.
const NOISE_TOKENS: &[&str] = &[
    "the",
    "pte",
    "ltd",
    "inc",
    "llc",
    "co",
    "corp",
    "plc",
    "www",
    "com",
    "net",
    "sg",
    "sgp",
    "singapore",
    "us",
    "usa",
];

/// Normalizes merchant text for comparison. The steps, in order:
///
/// 1. Lowercase (Unicode).
/// 2. Strip one card-processor prefix (`sq`, `tst`, `paypal`, ... see
///    `PROCESSOR_PREFIXES`) followed by `*`, as in `SQ *BLUE BOTTLE`.
/// 3. Delete apostrophes (`'`, `’`), so `McDonald's` reads `mcdonalds`.
/// 4. Turn every other character that is not a letter or digit into a space, and split
///    into tokens.
/// 5. Drop reference tokens (four or more characters containing a digit, such as store
///    numbers) and noise tokens (`NOISE_TOKENS`). If that drops every token, keep them all.
/// 6. Join the tokens with single spaces.
pub fn normalize_merchant(text: &str) -> String {
    tokens(text).0.join(" ")
}

/// The normalized tokens of merchant text (`normalize_merchant`), and the reference
/// tokens that step 5 found.
fn tokens(text: &str) -> (Vec<String>, BTreeSet<String>) {
    let lower = text.to_lowercase();
    let mut rest = lower.trim_start();
    for prefix in PROCESSOR_PREFIXES {
        if let Some(after) = rest.strip_prefix(prefix)
            && let Some(after) = after.trim_start().strip_prefix('*')
        {
            rest = after;
            break;
        }
    }
    let cleaned: String = rest
        .chars()
        .filter(|c| !matches!(c, '\'' | '’'))
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect();
    let all: Vec<&str> = cleaned.split_whitespace().collect();
    let reference =
        |token: &str| token.chars().count() >= 4 && token.chars().any(|c| c.is_ascii_digit());
    let references = all
        .iter()
        .filter(|token| reference(token))
        .map(|token| (*token).to_owned())
        .collect();
    let kept: Vec<&str> = all
        .iter()
        .copied()
        .filter(|token| !reference(token) && !NOISE_TOKENS.contains(token))
        .collect();
    let kept = if kept.is_empty() { all } else { kept };
    (kept.into_iter().map(str::to_owned).collect(), references)
}

/// Similarity of two merchant texts in `[0, 1]`, over their normalized tokens:
///
/// - 1 when the normalized texts are equal.
/// - Otherwise the largest of the token Jaccard index, the trigram Jaccard index (taken
///   per token, padded with two spaces before and one after, as PostgreSQL's `pg_trgm`
///   does) and `CONTAINED` (0.8) when every token of the name with fewer tokens is a
///   token of the other, those tokens hold at least four letters, and at least one of
///   them is not a generic word (`GENERIC_TOKENS`): `Starbucks` and `STARBUCKS COFFEE`,
///   `Uber` and `UBER *TRIP`, but not `Coffee` and `FAMOUS COFFEE HOUSE`.
/// - At most `DIFFERENT_REFERENCES` (0.5) when both texts carry reference numbers and
///   share none: `HOTEL 1888` and `HOTEL 1929` are different hotels.
pub fn similarity(a: &str, b: &str) -> f64 {
    similarity_with(a, b, true)
}

/// `similarity` without the `CONTAINED` floor: how alike two bank descriptors are. A
/// hold and its settlement, or two copies of one alert, carry one descriptor.
pub fn descriptor_similarity(a: &str, b: &str) -> f64 {
    similarity_with(a, b, false)
}

fn similarity_with(a: &str, b: &str, containment: bool) -> f64 {
    let ((a, a_references), (b, b_references)) = (tokens(a), tokens(b));
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let value = if a == b {
        1.0
    } else {
        let set = |tokens: &[String]| -> BTreeSet<String> { tokens.iter().cloned().collect() };
        let trigrams = |tokens: &[String]| -> BTreeSet<[char; 3]> {
            let mut grams = BTreeSet::new();
            for token in tokens {
                let padded: Vec<char> = "  ".chars().chain(token.chars()).chain([' ']).collect();
                for window in padded.windows(3) {
                    grams.insert([window[0], window[1], window[2]]);
                }
            }
            grams
        };
        let (a_set, b_set) = (set(&a), set(&b));
        let (fewer, more) = if a_set.len() <= b_set.len() {
            (&a_set, &b_set)
        } else {
            (&b_set, &a_set)
        };
        let letters: usize = fewer
            .iter()
            .map(|token| token.chars().filter(|c| c.is_alphabetic()).count())
            .sum();
        let distinctive = fewer
            .iter()
            .any(|token| !GENERIC_TOKENS.contains(&token.as_str()));
        let contained = if containment && letters >= 4 && distinctive && fewer.is_subset(more) {
            CONTAINED
        } else {
            0.0
        };
        jaccard(&a_set, &b_set)
            .max(jaccard(&trigrams(&a), &trigrams(&b)))
            .max(contained)
    };
    if !a_references.is_empty()
        && !b_references.is_empty()
        && a_references.is_disjoint(&b_references)
    {
        value.min(DIFFERENT_REFERENCES)
    } else {
        value
    }
}

fn jaccard<T: Ord>(a: &BTreeSet<T>, b: &BTreeSet<T>) -> f64 {
    let shared = a.intersection(b).count();
    let all = a.len() + b.len() - shared;
    if all == 0 {
        0.0
    } else {
        shared as f64 / all as f64
    }
}

/// A transaction's matching facts.
struct Side<'a> {
    date: NaiveDate,
    flag: Flag,
    payee: Option<&'a str>,
    narration: &'a str,
    links: &'a [String],
    meta: &'a BTreeMap<String, String>,
    postings: &'a [Posting],
}

impl<'a> Side<'a> {
    fn of(entry: &'a Entry) -> Option<Self> {
        match entry {
            Entry::Transaction {
                date,
                flag,
                payee,
                narration,
                links,
                meta,
                postings,
                ..
            } => Some(Self {
                date: *date,
                flag: *flag,
                payee: payee.as_deref(),
                narration,
                links,
                meta,
                postings,
            }),
            _ => None,
        }
    }

    fn meta(&self, key: &str) -> Option<&'a str> {
        self.meta.get(key).map(String::as_str)
    }

    /// Email-sourced: the email pipeline made it, or a merge gave it an email.
    fn email(&self) -> bool {
        self.meta(META_SOURCE) == Some(SOURCE_EMAIL)
    }

    /// Linked to an email by its source or an email link.
    fn linked(&self) -> bool {
        self.email() || self.links.iter().any(|link| link.starts_with("email-"))
    }

    fn hold(&self) -> bool {
        self.meta(META_KIND) == Some(KIND_AUTH_HOLD)
    }

    fn hinted(&self) -> bool {
        self.meta.contains_key(META_POSSIBLE_DUPLICATE_OF)
    }

    fn bank_merchant(&self) -> Option<&'a str> {
        self.meta(META_BANK_MERCHANT)
            .filter(|text| !text.trim().is_empty())
    }
}

/// What the matcher committed for one op.
#[derive(Debug)]
pub struct Matched {
    /// The incoming op, possibly rewritten with a hint.
    pub committed: Committed,
    /// The automatic merge committed right after it, with its op id.
    pub merge: Option<(String, Committed)>,
    pub matched: Match,
}

/// The matcher's inputs besides the ledger state.
pub struct Request<'a> {
    pub source: Source,
    pub settings: Settings,
    pub aliases: &'a [MerchantAlias],
    /// The op id for an automatic merge. Without one, a merge outcome becomes a hint.
    pub merge_op_id: Option<&'a str>,
}

/// Runs the matcher on a `create` op and commits the outcome to `state`:
///
/// - `Create`: the op as submitted.
/// - `CreateWithHint`: the entry as a draft (`!`) with `possible_duplicate_of`.
/// - `Merge`: the op as submitted, then `merge { keep, absorb, auto: true }` with id
///   `merge_op_id`. If the ledger rejects that merge, the entry is committed with a hint
///   naming the candidate instead, and `merge_rejected` says why.
///
/// Other ops are committed as they are. On error the state is unchanged.
pub fn commit(
    state: &mut LedgerState,
    op_id: &str,
    op: Op,
    request: &Request,
) -> Result<Matched, OpError> {
    request.settings.validate()?;
    let Op::Create { entry } = &op else {
        return Ok(Matched {
            committed: state.commit(op_id, op)?,
            merge: None,
            matched: Match::create(),
        });
    };
    let mut matched = match_entry(
        state,
        op_id,
        entry,
        request.source,
        &request.settings,
        request.aliases,
    );
    match matched.outcome.clone() {
        Outcome::Create => Ok(Matched {
            committed: state.commit(op_id, op)?,
            merge: None,
            matched,
        }),
        Outcome::CreateWithHint {
            possible_duplicate_of,
        } => {
            let committed = state.commit(op_id, with_hint(entry, &possible_duplicate_of))?;
            Ok(Matched {
                committed,
                merge: None,
                matched,
            })
        }
        Outcome::Merge { keep, absorb } => {
            let mut next = state.clone();
            let committed = next.commit(op_id, op.clone())?;
            let merged = match request.merge_op_id {
                Some(merge_id) => next
                    .commit(
                        merge_id,
                        Op::Merge {
                            keep,
                            absorb,
                            auto: true,
                        },
                    )
                    .map(|merge| (merge_id.to_owned(), merge))
                    .map_err(|error| error.to_string()),
                None => Err("no merge op id was supplied".to_owned()),
            };
            match merged {
                Ok(merge) => {
                    *state = next;
                    Ok(Matched {
                        committed,
                        merge: Some(merge),
                        matched,
                    })
                }
                Err(reason) => {
                    let ids = hint_ids(&matched.candidates);
                    let committed = state.commit(op_id, with_hint(entry, &ids))?;
                    matched.outcome = Outcome::CreateWithHint {
                        possible_duplicate_of: ids,
                    };
                    matched.merge_rejected = Some(reason);
                    Ok(Matched {
                        committed,
                        merge: None,
                        matched,
                    })
                }
            }
        }
    }
}

/// `entry` as a draft whose `possible_duplicate_of` names `ids`. A confirmed entry
/// cannot carry the hint, so the review it asks for makes the entry a draft again.
fn with_hint(entry: &Entry, ids: &[String]) -> Op {
    let mut entry = entry.clone();
    if let Entry::Transaction { flag, meta, .. } = &mut entry {
        *flag = Flag::Draft;
        meta.insert(META_POSSIBLE_DUPLICATE_OF.into(), ids.join(","));
    }
    Op::Create { entry }
}
