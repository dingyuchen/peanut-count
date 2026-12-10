// Remove this module when M2's dispatch handles native v2 ops.
use std::collections::{BTreeMap, HashSet};

use anyhow::{Result, ensure};
use peanut_core::{
    email::{Kind, TransactionAnnotations},
    ledger::{Entry, Ledger, Record},
};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::CallError;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Op {
    pub(super) op_id: String,
    body: Value,
}

type Annotations = BTreeMap<String, TransactionAnnotations>;

pub(super) fn build(ops: Vec<Op>) -> Result<(Ledger, Annotations), CallError> {
    let mut seen = HashSet::with_capacity(ops.len());
    let mut annotations = BTreeMap::new();
    let mut records = Vec::with_capacity(ops.len());
    for Op { op_id, body } in ops {
        if op_id.is_empty() || op_id.chars().any(char::is_control) {
            return Err(CallError::schema(
                "op_id must be nonempty and contain no control characters",
            ));
        }
        if !seen.insert(op_id.clone()) {
            return Err(anyhow::anyhow!("duplicate op_id {op_id}").into());
        }
        let (entry, annotation) = decode_body(body)?;
        if let Some(annotation) = annotation {
            validate_annotation(&entry, &annotation)?;
            annotations.insert(op_id.clone(), annotation);
        }
        records.push(Record { id: op_id, entry });
    }
    for record in &records {
        if let Entry::Reverse { target, .. } = &record.entry
            && annotations.contains_key(target)
        {
            return Err(
                anyhow::anyhow!("cannot reverse a draft transaction; void or amend it").into(),
            );
        }
    }
    Ok((Ledger::build(records)?, annotations))
}

fn decode_body(body: Value) -> Result<(Entry, Option<TransactionAnnotations>), CallError> {
    let (body, annotation) = if body.get("op").is_some() {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Create {
            op: String,
            entry: Map<String, Value>,
        }
        let Create { op, mut entry } =
            serde_json::from_value(body).map_err(|error| CallError::schema(error.to_string()))?;
        if op != "create" {
            return Err(CallError::schema("expected an email create op"));
        }
        let extras = ["flag", "links", "meta"]
            .into_iter()
            .filter_map(|key| entry.remove(key).map(|value| (key.to_owned(), value)))
            .collect();
        let annotation = serde_json::from_value(Value::Object(extras))
            .map_err(|error| CallError::schema(error.to_string()))?;
        (Value::Object(entry), Some(annotation))
    } else {
        (body, None)
    };
    let entry =
        serde_json::from_value(body).map_err(|error| CallError::schema(error.to_string()))?;
    Ok((entry, annotation))
}

fn validate_annotation(entry: &Entry, annotation: &TransactionAnnotations) -> Result<()> {
    ensure!(
        matches!(entry, Entry::Transaction { .. })
            && annotation.flag == "!"
            && annotation
                .meta
                .get("source")
                .is_some_and(|source| source == "email")
            && annotation
                .meta
                .get("kind")
                .is_some_and(|kind| kind.parse::<Kind>().is_ok()),
        "expected a draft email transaction"
    );
    let mut links = HashSet::new();
    for link in &annotation.links {
        ensure!(
            !link.is_empty()
                && link
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_/.".contains(&b))
                && links.insert(link),
            "invalid or repeated email link"
        );
    }
    for (key, value) in &annotation.meta {
        ensure!(
            key.len() >= 2
                && key.as_bytes()[0].is_ascii_lowercase()
                && key
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
                && !matches!(key.as_str(), "filename" | "lineno")
                && value.len() <= 4096
                && !value.chars().any(char::is_control),
            "invalid email metadata"
        );
    }
    Ok(())
}

pub(super) fn canonical_body(entry: &Entry, annotation: Option<&TransactionAnnotations>) -> Value {
    let mut entry = json!(entry);
    if let Some(annotation) = annotation {
        entry["flag"] = json!(annotation.flag);
        entry["links"] = json!(annotation.links);
        entry["meta"] = json!(annotation.meta);
        return json!({"op": "create", "entry": entry});
    }
    entry
}
