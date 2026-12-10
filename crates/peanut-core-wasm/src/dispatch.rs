use peanut_core::{
    FORMAT,
    email::{self, EmailInput, Lookups, MerchantAlias},
    matcher::{self, Request, Settings, Source},
    ops::{Committed, LedgerState, Op, OpError, Status},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

/// One `{op_id, body}` pair. The body is a v2 op or a v1 bare entry (OPS.md).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Submitted {
    op_id: String,
    body: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct History {
    ops: Vec<Submitted>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Apply {
    ops: Vec<Submitted>,
    op: Submitted,
    /// Runs the matcher on a `create` (OPS.md "Matcher").
    #[serde(default, rename = "match")]
    matching: Option<Matching>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Matching {
    source: Source,
    #[serde(default)]
    settings: Settings,
    #[serde(default)]
    merchant_aliases: Vec<MerchantAlias>,
    /// The op id for an automatic merge. Without one, a merge outcome becomes a hint.
    #[serde(default)]
    merge_op_id: Option<String>,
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

impl From<OpError> for CallError {
    fn from(error: OpError) -> Self {
        Self {
            code: error.code.as_str(),
            message: error.message,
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
            let Apply { ops, op, matching } = decode(input)?;
            let mut state = replay(ops)?;
            let body = Op::from_body(op.body)?;
            let Some(matching) = matching else {
                return applied(&state.commit(&op.op_id, body)?);
            };
            let request = Request {
                source: matching.source,
                settings: matching.settings,
                aliases: &matching.merchant_aliases,
                merge_op_id: matching.merge_op_id.as_deref(),
            };
            let result = matcher::commit(&mut state, &op.op_id, body, &request)?;
            let mut output = applied(&result.committed)?;
            output["match"] = json!(result.matched);
            if let Some((op_id, merge)) = result.merge {
                let mut merge = applied(&merge)?;
                merge["op_id"] = json!(op_id);
                output["merge"] = merge;
            }
            Ok(output)
        }
        "ledger.check" => {
            let History { ops } = decode(input)?;
            replay(ops)?.ledger()?;
            Ok(json!({ "ok": true }))
        }
        "ledger.export" => {
            let History { ops } = decode(input)?;
            let ledger = replay(ops)?.ledger()?;
            ledger.validate_export()?;
            Ok(json!({ "beancount": ledger.export() }))
        }
        "ledger.state_summary" => {
            let History { ops } = decode(input)?;
            let state = replay(ops)?;
            let count = |wanted| {
                state
                    .directives()
                    .filter(|(_, _, status)| *status == wanted)
                    .count()
            };
            Ok(json!({
                "format": FORMAT,
                "directives": {
                    "active": count(Status::Active),
                    "voided": count(Status::Voided),
                    "merged": count(Status::Merged),
                },
                "aliases": state.learned_aliases().into_values().collect::<Vec<_>>(),
                "merges": state.merges(),
            }))
        }
        "email.fingerprint" => {
            let email: EmailInput = decode(input)?;
            Ok(json!({ "fingerprint": email::normalize(&email).fingerprint() }))
        }
        "email.parse" => {
            #[derive(Deserialize)]
            struct ParseEmail {
                email: EmailInput,
                #[serde(default)]
                lookups: Lookups,
            }
            let ParseEmail { email, lookups } = decode(input)?;
            Ok(json!(email::parse(&email, &lookups)))
        }
        _ => Err(CallError::schema(format!("unknown core function {name:?}"))),
    }
}

/// The `ledger.apply` output for one committed op (OPS.md "WASM functions").
fn applied(committed: &Committed) -> Result<Value, CallError> {
    let mut directives = Vec::new();
    let mut postings = Vec::new();
    for id in &committed.changed {
        let (directive, rows) = committed.ledger.materialize(id)?;
        directives.push(directive);
        postings.extend(rows);
    }
    let status_changes: Vec<_> = committed
        .status_changes
        .iter()
        .map(|(id, status)| json!({ "id": id, "status": status }))
        .collect();
    let alias_changes: Vec<_> = committed
        .alias_changes
        .iter()
        .map(|(pattern, alias)| json!({ "pattern": pattern, "alias": alias }))
        .collect();
    Ok(json!({
        "body": committed.op,
        "directives": directives,
        "postings": postings,
        "status_changes": status_changes,
        "alias_changes": alias_changes,
    }))
}

fn decode<T: DeserializeOwned>(input: &[u8]) -> Result<T, CallError> {
    serde_json::from_slice(input).map_err(|error| CallError::schema(error.to_string()))
}

/// Folds committed history. Errors in it make the stored ledger invalid (OPS.md).
fn replay(ops: Vec<Submitted>) -> Result<LedgerState, CallError> {
    let mut state = LedgerState::default();
    for Submitted { op_id, body } in ops {
        let op = Op::from_body(body).map_err(|error| error.in_history(&op_id))?;
        state
            .apply(&op_id, op)
            .map_err(|error| error.in_history(&op_id))?;
    }
    Ok(state)
}

#[cfg(test)]
mod tests;
