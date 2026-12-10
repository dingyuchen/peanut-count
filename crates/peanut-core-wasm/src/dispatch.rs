use peanut_core::email::{self, EmailInput, Lookups};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

const FORMAT: u32 = 1;
mod email_v1_compat;
use email_v1_compat::{Op, build, canonical_body};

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
            let (ledger, annotations) = build(ops)?;
            let annotation = annotations.get(&id);
            if annotation.is_some() {
                ledger.validate_export()?;
            }
            let body = canonical_body(ledger.canonical_entry(&id)?, annotation);
            let (directive, postings) = ledger.materialize(&id)?;
            let mut directive = json!(directive);
            if let Some(annotation) = annotation {
                directive["flag"] = json!(annotation.flag);
                directive["links"] = json!(json!(annotation.links).to_string());
                directive["meta"] = json!(json!(annotation.meta).to_string());
            }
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
            let (ledger, annotations) = build(ops)?;
            ledger.validate_export()?;
            Ok(json!({ "beancount": ledger.export_with_email_annotations(&annotations) }))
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

fn decode<T: DeserializeOwned>(input: &[u8]) -> Result<T, CallError> {
    serde_json::from_slice(input).map_err(|error| CallError::schema(error.to_string()))
}

#[cfg(test)]
mod tests;
