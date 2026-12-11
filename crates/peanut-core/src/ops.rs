//! Op model v2: the append-only change log and the directive state it folds into.
//!
//! `OPS.md` next to this crate's manifest is the JSON contract for these types.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fmt, mem,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ledger::{Entry, Flag, Ledger, Posting, Record};

/// `meta.source` value that marks an email-sourced entry, which a merge may absorb.
pub const SOURCE_EMAIL: &str = "email";
pub const META_SOURCE: &str = "source";
/// Email notification kind (`purchase`, `refund`, `transfer`, `auth_hold`, `reversal`).
pub const META_KIND: &str = "kind";
pub const KIND_AUTH_HOLD: &str = "auth_hold";
/// The bank's merchant text: the pattern of the alias a merge learns.
pub const META_BANK_MERCHANT: &str = "bank_merchant";
/// Matcher hint naming the directive(s) this draft may duplicate.
pub const META_POSSIBLE_DUPLICATE_OF: &str = "possible_duplicate_of";
/// Set to `"true"` on the kept entry of a merge op with `auto: true`.
pub const META_AUTO_MERGED: &str = "auto_merged";

/// One op body. Serializes to the canonical v2 form, `{"op": "<kind>", ...}`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Op {
    Create {
        entry: Entry,
    },
    Amend {
        target: String,
        entry: Entry,
    },
    Void {
        target: String,
    },
    Merge {
        keep: String,
        absorb: String,
        /// Set by the matcher for automatic merges; marks `keep` with `auto_merged`.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        auto: bool,
    },
    Unmerge {
        merge_op: String,
    },
    DismissDuplicate {
        target: String,
    },
}

impl Op {
    /// Reads a stored or submitted body. A JSON object with an `op` key is a v2 op;
    /// anything else is read as a v1 body, a bare entry, which means `create`.
    pub fn from_body(body: Value) -> Result<Self, OpError> {
        let result = if body.get("op").is_some() {
            serde_json::from_value(body)
        } else {
            serde_json::from_value(body).map(|entry| Self::Create { entry })
        };
        result.map_err(|error| OpError::schema(error.to_string()))
    }

    pub fn from_json(text: &str) -> Result<Self, OpError> {
        Self::from_body(serde_json::from_str(text).map_err(|e| OpError::schema(e.to_string()))?)
    }

    pub fn kind(&self) -> &'static str {
        match self {
            Self::Create { .. } => "create",
            Self::Amend { .. } => "amend",
            Self::Void { .. } => "void",
            Self::Merge { .. } => "merge",
            Self::Unmerge { .. } => "unmerge",
            Self::DismissDuplicate { .. } => "dismiss_duplicate",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Active,
    Voided,
    Merged,
}

/// Rejection codes shared with the sync protocol (`rejected[].code`).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// A ledger or op rule is broken.
    Invariant,
    /// The body is malformed.
    Schema,
    /// The op names a directive or merge that does not exist or is no longer in effect.
    StaleTarget,
    /// The op acts on a directive that was voided or merged.
    Merged,
}

impl ErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Invariant => "invariant",
            Self::Schema => "schema",
            Self::StaleTarget => "stale_target",
            Self::Merged => "merged",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OpError {
    pub code: ErrorCode,
    pub message: String,
}

impl OpError {
    fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn invariant(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Invariant, message)
    }

    pub fn schema(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Schema, message)
    }

    fn stale(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::StaleTarget, message)
    }

    fn merged(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Merged, message)
    }

    /// An error in already committed history means the stored ledger is invalid, so
    /// only `schema` keeps its code. Everything else becomes `invariant`.
    pub fn in_history(self, op_id: &str) -> Self {
        let code = match self.code {
            ErrorCode::Schema => ErrorCode::Schema,
            _ => ErrorCode::Invariant,
        };
        Self::new(code, format!("op {op_id}: {}", self.message))
    }
}

impl fmt::Display for OpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for OpError {}

impl From<anyhow::Error> for OpError {
    fn from(error: anyhow::Error) -> Self {
        Self::invariant(format!("{error:#}"))
    }
}

/// A merchant alias learned by a merge: the bank's merchant text maps to the payee
/// (and, when unambiguous, the counter-account) of the kept entry.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct Alias {
    pub payee: String,
    pub account: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct LearnedAlias {
    pub pattern: String,
    pub payee: String,
    pub account: Option<String>,
    pub merge_op: String,
}

/// A merge currently in effect.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct MergeInfo {
    pub merge_op: String,
    pub keep: String,
    pub absorb: String,
    pub auto: bool,
    /// Neither entry changed since the merge, so `unmerge` passes the op rules.
    /// Ledger validation (balance assertions, for example) can still reject it.
    pub undoable: bool,
}

/// What an op changed, for incremental materialization.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Effect {
    /// Directives created or modified, in order. Their rows and postings are rewritten.
    pub changed: Vec<String>,
    /// Directives whose status changed.
    pub status_changes: Vec<(String, Status)>,
}

/// The result of committing one op.
pub struct Committed {
    /// Canonical post-booking body to store.
    pub op: Op,
    /// The ledger of active directives after the op.
    pub ledger: Ledger,
    pub changed: Vec<String>,
    pub status_changes: Vec<(String, Status)>,
    /// Patterns whose effective learned alias changed, with the new alias or `None`.
    pub alias_changes: Vec<(String, Option<Alias>)>,
}

impl fmt::Debug for Committed {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Committed")
            .field("op", &self.op)
            .field("changed", &self.changed)
            .field("status_changes", &self.status_changes)
            .field("alias_changes", &self.alias_changes)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Debug)]
struct Directive {
    entry: Entry,
    status: Status,
    /// Identifies the entry's content and reversal state. Any change takes a fresh value,
    /// and unmerge restores the pre-merge value along with the pre-merge content.
    version: u64,
    /// A reversal targets this transaction. Reversals are permanent.
    reversed: bool,
}

#[derive(Clone, Debug)]
struct MergeRecord {
    keep: String,
    absorb: String,
    auto: bool,
    keep_before: Entry,
    keep_version_before: u64,
    keep_version_after: u64,
    absorb_version_before: u64,
    alias: Option<(String, Alias)>,
    /// Why the merge is no longer in effect; `None` while it is.
    ended: Option<Ended>,
}

impl MergeRecord {
    fn in_effect(&self) -> bool {
        self.ended.is_none()
    }
}

#[derive(Clone, Copy, Debug)]
enum Ended {
    Unmerged,
    /// `keep` was voided after the merge could no longer be undone. The absorbed entry
    /// returned to `active`.
    KeepVoided,
}

/// Directive state folded from ops in `seq` order.
///
/// `apply` enforces the op rules (targets, flags, statuses). Ledger rules (balancing,
/// open accounts, lots) are checked by building [`LedgerState::ledger`], which
/// [`LedgerState::commit`] does for each new op.
#[derive(Clone, Debug, Default)]
pub struct LedgerState {
    order: Vec<String>,
    directives: HashMap<String, Directive>,
    ops: HashMap<String, &'static str>,
    merges: HashMap<String, MergeRecord>,
    merge_order: Vec<String>,
    clock: u64,
}

impl LedgerState {
    /// Folds committed history. Errors are reported with [`OpError::in_history`].
    pub fn replay<I>(ops: I) -> Result<Self, OpError>
    where
        I: IntoIterator<Item = (String, Op)>,
    {
        let mut state = Self::default();
        for (op_id, op) in ops {
            state
                .apply(&op_id, op)
                .map_err(|error| error.in_history(&op_id))?;
        }
        Ok(state)
    }

    /// Validates `op` against the op rules, the ledger rules and Beancount export
    /// limits, applies it, and returns its canonical body. On error the state is unchanged.
    pub fn commit(&mut self, op_id: &str, op: Op) -> Result<Committed, OpError> {
        let mut next = self.clone();
        let effect = next.apply(op_id, op.clone())?;
        let ledger = next.ledger()?;
        // A committed ledger must always export, so reject ops that would break that.
        ledger.validate_export()?;
        for id in &effect.changed {
            let entry = ledger.canonical_entry(id)?.clone();
            if let Some(directive) = next.directives.get_mut(id) {
                directive.entry = entry;
            }
        }
        let canonical = |id: &str| {
            next.entry(id)
                .cloned()
                .ok_or_else(|| OpError::invariant(format!("directive {id} is missing")))
        };
        let op = match op {
            Op::Create { .. } => Op::Create {
                entry: canonical(op_id)?,
            },
            Op::Amend { target, .. } => Op::Amend {
                entry: canonical(&target)?,
                target,
            },
            other => other,
        };
        // Merge and unmerge change learned aliases, and so does a void that ends merges.
        let alias_changes = alias_changes(self.learned_aliases(), next.learned_aliases());
        *self = next;
        Ok(Committed {
            op,
            ledger,
            changed: effect.changed,
            status_changes: effect.status_changes,
            alias_changes,
        })
    }

    /// Applies the op rules only. On error the state is unchanged.
    pub fn apply(&mut self, op_id: &str, op: Op) -> Result<Effect, OpError> {
        ensure_id(op_id)?;
        if self.ops.contains_key(op_id) {
            return Err(OpError::invariant(format!("duplicate op_id {op_id}")));
        }
        let kind = op.kind();
        let effect = match op {
            Op::Create { entry } => self.create(op_id, entry)?,
            Op::Amend { target, mut entry } => {
                if !matches!(entry, Entry::Transaction { .. } | Entry::Budget { .. }) {
                    return Err(OpError::schema(
                        "amend entry must be a transaction or a budget",
                    ));
                }
                let directive = self.editable(&target, "target")?;
                if mem::discriminant(&directive.entry) != mem::discriminant(&entry) {
                    return Err(OpError::invariant(format!(
                        "amend of {target} must keep its entry type"
                    )));
                }
                // Confirming resolves the review, so a duplicate hint cannot stay.
                if let Entry::Transaction {
                    flag: Flag::Cleared,
                    meta,
                    ..
                } = &mut entry
                {
                    meta.remove(META_POSSIBLE_DUPLICATE_OF);
                }
                let version = self.tick();
                let directive = self.directive_mut(&target)?;
                directive.entry = entry;
                directive.version = version;
                Effect {
                    changed: vec![target],
                    status_changes: Vec::new(),
                }
            }
            Op::Void { target } => {
                self.editable(&target, "target")?;
                // A draft that absorbed a hold is still a draft. While its merge can be
                // undone exactly, Undo is the way back, so the void waits for it.
                if let Some(merge_op) = self.merge_keeping(&target)
                    && self.unmerge_conflict(&self.merges[merge_op]).is_none()
                {
                    return Err(OpError::invariant(format!(
                        "target {target} is the keep of merge {merge_op}; unmerge first"
                    )));
                }
                let version = self.tick();
                let directive = self.directive_mut(&target)?;
                directive.status = Status::Voided;
                directive.version = version;
                // Past Undo (keep was amended), the void ends its merges and returns each
                // absorbed email to review rather than dropping it with `keep`.
                let mut status_changes = vec![(target.clone(), Status::Voided)];
                status_changes.extend(self.end_merges_keeping(&target)?);
                Effect {
                    changed: Vec::new(),
                    status_changes,
                }
            }
            Op::Merge { keep, absorb, auto } => self.merge(op_id, keep, absorb, auto)?,
            Op::Unmerge { merge_op } => self.unmerge(&merge_op)?,
            Op::DismissDuplicate { target } => {
                let directive = self.draft(&target, "target")?;
                if !meta(&directive.entry).contains_key(META_POSSIBLE_DUPLICATE_OF) {
                    return Err(OpError::invariant(format!(
                        "target {target} has no {META_POSSIBLE_DUPLICATE_OF} hint"
                    )));
                }
                let version = self.tick();
                let directive = self.directive_mut(&target)?;
                if let Entry::Transaction { meta, .. } = &mut directive.entry {
                    meta.remove(META_POSSIBLE_DUPLICATE_OF);
                }
                directive.version = version;
                Effect {
                    changed: vec![target],
                    status_changes: Vec::new(),
                }
            }
        };
        self.ops.insert(op_id.to_owned(), kind);
        Ok(effect)
    }

    /// Builds the ledger of active directives. Voided and merged entries are left out
    /// of balances, budgets, reports and export.
    pub fn ledger(&self) -> anyhow::Result<Ledger> {
        Ledger::build(self.records())
    }

    /// Active directives in creation order.
    pub fn records(&self) -> Vec<Record> {
        self.directives()
            .filter(|(_, _, status)| *status == Status::Active)
            .map(|(id, entry, _)| Record {
                id: id.to_owned(),
                entry: entry.clone(),
            })
            .collect()
    }

    /// Every directive, including voided and merged ones, in creation order.
    pub fn directives(&self) -> impl Iterator<Item = (&str, &Entry, Status)> {
        self.order.iter().filter_map(|id| {
            let directive = self.directives.get(id)?;
            Some((id.as_str(), &directive.entry, directive.status))
        })
    }

    pub fn entry(&self, id: &str) -> Option<&Entry> {
        self.directives.get(id).map(|directive| &directive.entry)
    }

    pub fn status(&self, id: &str) -> Option<Status> {
        self.directives.get(id).map(|directive| directive.status)
    }

    /// The effective alias per pattern. When several merges in effect learned the same
    /// pattern, the latest one wins.
    pub fn learned_aliases(&self) -> BTreeMap<String, LearnedAlias> {
        let mut aliases = BTreeMap::new();
        for merge_op in &self.merge_order {
            let Some(merge) = self.merges.get(merge_op) else {
                continue;
            };
            if let (true, Some((pattern, alias))) = (merge.in_effect(), &merge.alias) {
                aliases.insert(
                    pattern.clone(),
                    LearnedAlias {
                        pattern: pattern.clone(),
                        payee: alias.payee.clone(),
                        account: alias.account.clone(),
                        merge_op: merge_op.clone(),
                    },
                );
            }
        }
        aliases
    }

    /// Merges in effect, in commit order.
    pub fn merges(&self) -> Vec<MergeInfo> {
        self.merge_order
            .iter()
            .filter_map(|merge_op| {
                let merge = self
                    .merges
                    .get(merge_op)
                    .filter(|merge| merge.in_effect())?;
                Some(MergeInfo {
                    merge_op: merge_op.clone(),
                    keep: merge.keep.clone(),
                    absorb: merge.absorb.clone(),
                    auto: merge.auto,
                    undoable: self.unmerge_conflict(merge).is_none(),
                })
            })
            .collect()
    }

    fn tick(&mut self) -> u64 {
        self.clock += 1;
        self.clock
    }

    fn directive_mut(&mut self, id: &str) -> Result<&mut Directive, OpError> {
        self.directives
            .get_mut(id)
            .ok_or_else(|| OpError::stale(format!("directive {id} does not exist")))
    }

    /// An existing directive that was neither voided nor merged.
    fn active(&self, id: &str, role: &str) -> Result<&Directive, OpError> {
        let directive = self
            .directives
            .get(id)
            .ok_or_else(|| OpError::stale(format!("{role} {id} does not exist")))?;
        match directive.status {
            Status::Active => Ok(directive),
            Status::Voided => Err(OpError::merged(format!("{role} {id} was voided"))),
            Status::Merged => Err(OpError::merged(format!(
                "{role} {id} was merged into another entry"
            ))),
        }
    }

    fn transaction(&self, id: &str, role: &str) -> Result<&Directive, OpError> {
        let directive = self.active(id, role)?;
        match directive.entry {
            Entry::Transaction { .. } => Ok(directive),
            _ => Err(OpError::invariant(format!(
                "{role} {id} is not a transaction"
            ))),
        }
    }

    /// An active `!` transaction or budget: what `amend` and `void` may change.
    fn editable(&self, id: &str, role: &str) -> Result<&Directive, OpError> {
        let directive = self.active(id, role)?;
        match directive.entry {
            Entry::Transaction {
                flag: Flag::Draft, ..
            }
            | Entry::Budget { .. } => Ok(directive),
            Entry::Transaction { .. } => Err(OpError::invariant(format!(
                "{role} {id} is confirmed; correct it with a reversal"
            ))),
            _ => Err(OpError::invariant(format!(
                "{role} {id} is not a draft transaction or a budget"
            ))),
        }
    }

    /// An active `!` transaction.
    fn draft(&self, id: &str, role: &str) -> Result<&Directive, OpError> {
        let directive = self.transaction(id, role)?;
        match directive.entry {
            Entry::Transaction {
                flag: Flag::Draft, ..
            } => Ok(directive),
            _ => Err(OpError::invariant(format!(
                "{role} {id} is confirmed; correct it with a reversal"
            ))),
        }
    }

    fn create(&mut self, op_id: &str, entry: Entry) -> Result<Effect, OpError> {
        if let Entry::Reverse { target, .. } = &entry {
            let directive = self.active(target, "reversal target")?;
            match directive.entry {
                Entry::Transaction {
                    flag: Flag::Cleared,
                    ..
                } if directive.reversed => {
                    return Err(OpError::invariant(format!(
                        "transaction {target} was already reversed"
                    )));
                }
                Entry::Transaction {
                    flag: Flag::Cleared,
                    ..
                } => {}
                Entry::Transaction { .. } => {
                    return Err(OpError::invariant(format!(
                        "draft {target} cannot be reversed; amend or void it instead"
                    )));
                }
                Entry::Reverse { .. } => {
                    return Err(OpError::invariant("a reversal cannot itself be reversed"));
                }
                _ => {
                    return Err(OpError::invariant(format!(
                        "reversal target {target} is not a transaction"
                    )));
                }
            }
            let version = self.tick();
            let directive = self.directive_mut(target)?;
            directive.version = version;
            directive.reversed = true;
        }
        let version = self.tick();
        self.order.push(op_id.to_owned());
        self.directives.insert(
            op_id.to_owned(),
            Directive {
                entry,
                status: Status::Active,
                version,
                reversed: false,
            },
        );
        Ok(Effect {
            changed: vec![op_id.to_owned()],
            status_changes: Vec::new(),
        })
    }

    fn merge(
        &mut self,
        op_id: &str,
        keep: String,
        absorb: String,
        auto: bool,
    ) -> Result<Effect, OpError> {
        if keep == absorb {
            return Err(OpError::invariant(format!(
                "cannot merge {keep} into itself"
            )));
        }
        let kept = self.transaction(&keep, "keep")?;
        // Merging into a reversed entry would hide the absorbed charge behind a net zero.
        if kept.reversed {
            return Err(OpError::invariant(format!("keep {keep} was reversed")));
        }
        let absorbed = self.draft(&absorb, "absorb")?;
        if meta(&absorbed.entry).get(META_SOURCE).map(String::as_str) != Some(SOURCE_EMAIL) {
            return Err(OpError::invariant(format!(
                "absorb {absorb} is not email-sourced ({META_SOURCE}: \"{SOURCE_EMAIL}\")"
            )));
        }
        let merged = merged_keep(&keep, &kept.entry, &absorbed.entry, auto)?;
        let alias = learned_alias(&merged, &absorbed.entry);
        let mut record = MergeRecord {
            keep: keep.clone(),
            absorb: absorb.clone(),
            auto,
            keep_before: kept.entry.clone(),
            keep_version_before: kept.version,
            keep_version_after: 0,
            absorb_version_before: absorbed.version,
            alias,
            ended: None,
        };

        let version = self.tick();
        let directive = self.directive_mut(&keep)?;
        directive.entry = merged;
        directive.version = version;
        record.keep_version_after = version;
        let version = self.tick();
        let directive = self.directive_mut(&absorb)?;
        directive.status = Status::Merged;
        directive.version = version;
        self.merges.insert(op_id.to_owned(), record);
        self.merge_order.push(op_id.to_owned());
        Ok(Effect {
            changed: vec![keep],
            status_changes: vec![(absorb, Status::Merged)],
        })
    }

    fn unmerge(&mut self, merge_op: &str) -> Result<Effect, OpError> {
        match self.ops.get(merge_op) {
            None => {
                return Err(OpError::stale(format!(
                    "merge op {merge_op} does not exist"
                )));
            }
            Some(&"merge") => {}
            Some(kind) => {
                return Err(OpError::invariant(format!(
                    "op {merge_op} is a {kind}, not a merge"
                )));
            }
        }
        let merge = self
            .merges
            .get(merge_op)
            .ok_or_else(|| OpError::invariant(format!("merge {merge_op} has no record")))?;
        match merge.ended {
            None => {}
            Some(Ended::Unmerged) => {
                return Err(OpError::stale(format!(
                    "merge {merge_op} was already undone"
                )));
            }
            Some(Ended::KeepVoided) => {
                return Err(OpError::stale(format!(
                    "merge {merge_op} ended when its keep {} was voided",
                    merge.keep
                )));
            }
        }
        if let Some(conflict) = self.unmerge_conflict(merge) {
            return Err(OpError::invariant(format!(
                "cannot unmerge {merge_op}: {conflict}"
            )));
        }
        let merge = merge.clone();
        let directive = self.directive_mut(&merge.keep)?;
        directive.entry = merge.keep_before;
        directive.version = merge.keep_version_before;
        let directive = self.directive_mut(&merge.absorb)?;
        directive.status = Status::Active;
        directive.version = merge.absorb_version_before;
        if let Some(record) = self.merges.get_mut(merge_op) {
            record.ended = Some(Ended::Unmerged);
        }
        Ok(Effect {
            changed: vec![merge.keep],
            status_changes: vec![(merge.absorb, Status::Active)],
        })
    }

    /// The latest merge in effect whose `keep` is `id`.
    fn merge_keeping(&self, id: &str) -> Option<&str> {
        self.merge_order.iter().rev().find_map(|merge_op| {
            let merge = &self.merges[merge_op];
            (merge.in_effect() && merge.keep == id).then_some(merge_op.as_str())
        })
    }

    /// Ends every merge in effect whose `keep` is `id`, which is being voided. Each
    /// absorbed entry returns to `active` exactly as before its merge, version included,
    /// so it can be reviewed again. Returns their status changes in merge order.
    fn end_merges_keeping(&mut self, id: &str) -> Result<Vec<(String, Status)>, OpError> {
        let mut changes = Vec::new();
        for merge_op in &self.merge_order {
            let Some(merge) = self.merges.get_mut(merge_op) else {
                continue;
            };
            if !merge.in_effect() || merge.keep != id {
                continue;
            }
            merge.ended = Some(Ended::KeepVoided);
            let absorbed = self.directives.get_mut(&merge.absorb).ok_or_else(|| {
                OpError::invariant(format!("directive {} is missing", merge.absorb))
            })?;
            absorbed.status = Status::Active;
            absorbed.version = merge.absorb_version_before;
            changes.push((merge.absorb.clone(), Status::Active));
        }
        Ok(changes)
    }

    /// Why a merge can no longer be undone exactly, if it cannot.
    fn unmerge_conflict(&self, merge: &MergeRecord) -> Option<String> {
        let keep = self.directives.get(&merge.keep)?;
        if keep.status != Status::Active {
            return Some(format!(
                "keep {} was {} after the merge; undo that first",
                merge.keep,
                match keep.status {
                    Status::Merged => "absorbed by a later merge",
                    _ => "voided",
                }
            ));
        }
        if keep.version != merge.keep_version_after {
            return Some(format!(
                "keep {} changed after the merge: it was amended, reversed or kept in a \
                 later merge. Undo a later merge first; an amend or reversal stays",
                merge.keep
            ));
        }
        let absorb = self.directives.get(&merge.absorb)?;
        (absorb.status != Status::Merged)
            .then(|| format!("absorb {} is no longer merged", merge.absorb))
    }
}

fn ensure_id(op_id: &str) -> Result<(), OpError> {
    if op_id.is_empty() || op_id.chars().any(char::is_control) {
        return Err(OpError::schema(
            "op_id must be nonempty and contain no control characters",
        ));
    }
    Ok(())
}

fn meta(entry: &Entry) -> &BTreeMap<String, String> {
    static NO_META: BTreeMap<String, String> = BTreeMap::new();
    match entry {
        Entry::Transaction { meta, .. } => meta,
        _ => &NO_META,
    }
}

/// `keep` after absorbing an email entry: with the email's metadata and links, and `*`
/// unless the email is a hold. A hold `keep` (`kind: auth_hold`) takes the absorbed amount.
fn merged_keep(id: &str, keep: &Entry, absorb: &Entry, auto: bool) -> Result<Entry, OpError> {
    let mut entry = keep.clone();
    let (
        Entry::Transaction {
            flag,
            links,
            meta,
            postings,
            ..
        },
        Entry::Transaction {
            links: absorb_links,
            meta: absorb_meta,
            postings: absorb_postings,
            ..
        },
    ) = (&mut entry, absorb)
    else {
        return Err(OpError::invariant("only transactions can be merged"));
    };
    let is_hold = |meta: &BTreeMap<String, String>| {
        meta.get(META_KIND).map(String::as_str) == Some(KIND_AUTH_HOLD)
    };
    if is_hold(meta) {
        let settled = settled_postings(postings, absorb_postings)?;
        if flag.is_cleared() && settled != *postings {
            return Err(OpError::invariant(format!(
                "confirmed hold {id} cannot take a different settled amount"
            )));
        }
        *postings = settled;
        meta.remove(META_KIND);
    }
    meta.remove(META_POSSIBLE_DUPLICATE_OF);
    // Absorbed values win, so absorbing a hold makes `keep` a hold (`kind: auth_hold`).
    for (key, value) in absorb_meta {
        if key != META_POSSIBLE_DUPLICATE_OF && key != META_AUTO_MERGED {
            meta.insert(key.clone(), value.clone());
        }
    }
    if auto {
        meta.insert(META_AUTO_MERGED.into(), "true".into());
    }
    for link in absorb_links {
        if !links.contains(link) {
            links.push(link.clone());
        }
    }
    // Only the user confirms an entry. An automatic merge leaves the flag alone, so a
    // draft keep stays a draft for review. An absorbed hold leaves it alone too: a draft
    // stays a draft hold until the settled alert is merged in and confirms the amount.
    if !auto && !is_hold(absorb_meta) {
        *flag = Flag::Cleared;
    }
    Ok(entry)
}

/// The hold's postings, with each amount's magnitude replaced by the settled amount.
/// Both sides must be two plain postings in one currency that share an account
/// moving in the same direction.
fn settled_postings(hold: &[Posting], settled: &[Posting]) -> Result<Vec<Posting>, OpError> {
    let simple = |postings: &[Posting]| {
        postings.len() == 2
            && postings[0].units.currency == postings[1].units.currency
            && postings.iter().all(|posting| {
                posting.cost.is_none()
                    && posting.price.is_none()
                    && !posting.sell
                    && posting.lot.is_none()
            })
    };
    if !simple(hold) || !simple(settled) {
        return Err(OpError::invariant(
            "a hold→settled merge needs two plain postings in one currency on each side",
        ));
    }
    if hold[0].units.currency != settled[0].units.currency {
        return Err(OpError::invariant(
            "the settled entry uses a different currency than the hold",
        ));
    }
    let signum = |posting: &Posting| -> Result<i8, OpError> {
        let value = posting.units.parse()?;
        Ok(if value > 0 {
            1
        } else if value < 0 {
            -1
        } else {
            0
        })
    };
    let mut shared = false;
    for left in hold {
        for right in settled.iter().filter(|right| right.account == left.account) {
            if signum(left)? != signum(right)? {
                return Err(OpError::invariant(
                    "the hold and the settled entry move money in different directions",
                ));
            }
            shared = true;
        }
    }
    if !shared {
        return Err(OpError::invariant(
            "the hold and the settled entry share no account",
        ));
    }
    let text = &settled[0].units.number;
    let text = text.strip_prefix('-').unwrap_or(text);
    let magnitude = settled[0].units.parse()?.abs();
    hold.iter()
        .map(|posting| {
            let value = posting.units.parse()?;
            let mut posting = posting.clone();
            if value.abs() != magnitude {
                posting.units.number = if value < 0 && magnitude != 0 {
                    format!("-{text}")
                } else {
                    text.to_owned()
                };
            }
            Ok(posting)
        })
        .collect()
}

/// `bank_merchant` → the kept payee. The account is the kept entry's single account
/// other than the email's source account (its first posting), when there is one.
fn learned_alias(keep: &Entry, absorb: &Entry) -> Option<(String, Alias)> {
    let (
        Entry::Transaction {
            payee: Some(payee),
            postings,
            ..
        },
        Entry::Transaction {
            meta,
            postings: absorb_postings,
            ..
        },
    ) = (keep, absorb)
    else {
        return None;
    };
    let pattern = meta
        .get(META_BANK_MERCHANT)
        .filter(|text| !text.is_empty())?;
    if payee.is_empty() {
        return None;
    }
    let source = absorb_postings.first().map(|posting| &posting.account);
    let accounts: BTreeSet<_> = postings
        .iter()
        .map(|posting| &posting.account)
        .filter(|account| Some(*account) != source)
        .collect();
    let mut accounts = accounts.into_iter();
    let account = match (accounts.next(), accounts.next()) {
        (Some(account), None) => Some(account.clone()),
        _ => None,
    };
    Some((
        pattern.clone(),
        Alias {
            payee: payee.clone(),
            account,
        },
    ))
}

fn alias_changes(
    before: BTreeMap<String, LearnedAlias>,
    after: BTreeMap<String, LearnedAlias>,
) -> Vec<(String, Option<Alias>)> {
    let alias = |learned: Option<&LearnedAlias>| {
        learned.map(|learned| Alias {
            payee: learned.payee.clone(),
            account: learned.account.clone(),
        })
    };
    let patterns: BTreeSet<_> = before.keys().chain(after.keys()).collect();
    patterns
        .into_iter()
        .filter_map(|pattern| {
            let next = alias(after.get(pattern));
            (alias(before.get(pattern)) != next).then(|| (pattern.clone(), next))
        })
        .collect()
}
