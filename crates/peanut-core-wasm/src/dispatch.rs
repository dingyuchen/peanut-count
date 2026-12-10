use std::collections::HashSet;

use peanut_core::ledger::{Entry, Ledger, Record};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

const FORMAT: u32 = 1;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Op {
    op_id: String,
    body: Entry,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct History {
    ops: Vec<Op>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Apply {
    ops: Vec<Op>,
    op: Op,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum Response {
    Ok(Value),
    Err(CallError),
}

#[derive(Serialize)]
struct CallError {
    code: &'static str,
    message: String,
}

impl CallError {
    fn schema(message: impl Into<String>) -> Self {
        Self {
            code: "schema",
            message: message.into(),
        }
    }
}

impl From<anyhow::Error> for CallError {
    fn from(error: anyhow::Error) -> Self {
        Self {
            code: "invariant",
            message: format!("{error:#}"),
        }
    }
}

pub(super) fn call(name: &[u8], input: &[u8]) -> Vec<u8> {
    let response = match dispatch(name, input) {
        Ok(value) => Response::Ok(value),
        Err(error) => Response::Err(error),
    };
    serde_json::to_vec(&response).unwrap_or_else(|_| {
        br#"{"err":{"code":"internal","message":"failed to encode core response"}}"#.to_vec()
    })
}

fn dispatch(name: &[u8], input: &[u8]) -> Result<Value, CallError> {
    let name =
        std::str::from_utf8(name).map_err(|_| CallError::schema("function name must be UTF-8"))?;
    match name {
        "version" => {
            decode::<()>(input)?;
            Ok(json!({ "core": peanut_core::VERSION, "format": FORMAT }))
        }
        "ledger.apply" => {
            let Apply { mut ops, op } = decode(input)?;
            let id = op.op_id.clone();
            ops.push(op);
            let ledger = build(ops)?;
            let body = ledger.canonical_entry(&id)?;
            let (directive, postings) = ledger.materialize(&id)?;
            Ok(json!({
                "body": body,
                "directives": [directive],
                "postings": postings,
                "status_changes": [],
            }))
        }
        "ledger.check" => {
            let History { ops } = decode(input)?;
            build(ops)?;
            Ok(json!({ "ok": true }))
        }
        "ledger.export" => {
            let History { ops } = decode(input)?;
            let ledger = build(ops)?;
            ledger.validate_export()?;
            Ok(json!({ "beancount": ledger.export() }))
        }
        _ => Err(CallError::schema(format!("unknown core function {name:?}"))),
    }
}

fn decode<T: DeserializeOwned>(input: &[u8]) -> Result<T, CallError> {
    serde_json::from_slice(input).map_err(|error| CallError::schema(error.to_string()))
}

fn build(ops: Vec<Op>) -> Result<Ledger, CallError> {
    let mut seen = HashSet::with_capacity(ops.len());
    for op in &ops {
        if op.op_id.is_empty() || op.op_id.chars().any(char::is_control) {
            return Err(CallError::schema(
                "op_id must be nonempty and contain no control characters",
            ));
        }
        if !seen.insert(&op.op_id) {
            return Err(anyhow::anyhow!("duplicate op_id {}", op.op_id).into());
        }
    }
    let records = ops
        .into_iter()
        .map(|op| Record {
            id: op.op_id,
            entry: op.body,
        })
        .collect();
    Ok(Ledger::build(records)?)
}

#[cfg(test)]
mod tests;
