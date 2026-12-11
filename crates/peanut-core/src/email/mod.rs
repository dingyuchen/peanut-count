mod normalize;
mod templates;

use std::{cell::LazyCell, collections::BTreeMap, str::FromStr};

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::{
    ledger::{Amount, Entry, Flag, Posting},
    ops::{KIND_AUTH_HOLD, META_BANK_MERCHANT, META_KIND, META_SOURCE, Op, SOURCE_EMAIL},
};

pub use normalize::{EmailInput, GmailConfirmation, Header, NormalizedEmail, normalize};

pub trait Extractor {
    fn extract(&self, email: &NormalizedEmail) -> Option<ParsedTxn>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Purchase,
    Refund,
    Transfer,
    AuthHold,
    Reversal,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Purchase => "purchase",
            Self::Refund => "refund",
            Self::Transfer => "transfer",
            Self::AuthHold => KIND_AUTH_HOLD,
            Self::Reversal => "reversal",
        }
    }
}

impl FromStr for Kind {
    type Err = ();

    fn from_str(input: &str) -> Result<Self, Self::Err> {
        match input {
            "purchase" => Ok(Self::Purchase),
            "refund" => Ok(Self::Refund),
            "transfer" => Ok(Self::Transfer),
            KIND_AUTH_HOLD => Ok(Self::AuthHold),
            "reversal" => Ok(Self::Reversal),
            _ => Err(()),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct Fields {
    pub bank: String,
    pub date: NaiveDate,
    /// Nonzero decimal magnitude, with grouping removed and '.' as decimal separator.
    pub amount: String,
    pub currency: String,
    pub merchant: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub card_last4: String,
    pub kind: Kind,
    pub outflow: bool,
}

#[derive(Debug)]
pub struct ParsedTxn {
    pub fields: Fields,
    pub confidence: f64,
    pub extractor_id: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct Lookups {
    pub account_hints: Vec<AccountHint>,
    pub category_rules: Vec<CategoryRule>,
    pub merchant_aliases: Vec<MerchantAlias>,
    /// Most recent first.
    pub payee_history: Vec<PayeeHistory>,
}

#[derive(Debug, Deserialize)]
pub struct AccountHint {
    pub bank: String,
    pub card_last4: String,
    pub account: String,
}

#[derive(Debug, Deserialize)]
pub struct CategoryRule {
    pub id: String,
    pub priority: i64,
    #[serde(rename = "match")]
    pub pattern: String,
    pub account: String,
}

#[derive(Debug, Deserialize)]
pub struct MerchantAlias {
    pub pattern: String,
    pub payee: String,
    pub account: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct PayeeHistory {
    pub payee: String,
    pub source_account: String,
    pub account: String,
}

/// Whitespace-collapsed lowercase text: how merchant aliases and category rules are looked up.
pub(crate) fn lookup_key(s: &str) -> String {
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn map_transaction(parsed: &ParsedTxn, lookups: &Lookups, fingerprint: &str) -> Option<Op> {
    let fields = &parsed.fields;
    let source = lookups
        .account_hints
        .iter()
        .filter(|hint| hint.bank == fields.bank)
        .find(|hint| hint.card_last4 == fields.card_last4)
        .or_else(|| {
            lookups
                .account_hints
                .iter()
                .find(|hint| hint.bank == fields.bank && hint.card_last4.is_empty())
        })?;
    let merchant = lookup_key(&fields.merchant);
    let rule = lookups
        .category_rules
        .iter()
        .filter(|rule| {
            let pattern = lookup_key(&rule.pattern);
            !pattern.is_empty() && merchant.contains(&pattern)
        })
        .max_by(|a, b| a.priority.cmp(&b.priority).then_with(|| b.id.cmp(&a.id)));
    let alias = lookups
        .merchant_aliases
        .iter()
        .find(|alias| lookup_key(&alias.pattern) == merchant);
    let payee = alias.map_or(fields.merchant.as_str(), |alias| alias.payee.as_str());
    let payee_key = lookup_key(payee);
    let account = rule
        .map(|rule| rule.account.as_str())
        .or_else(|| alias.and_then(|alias| alias.account.as_deref()))
        .or_else(|| {
            lookups
                .payee_history
                .iter()
                .find(|row| {
                    row.source_account == source.account && lookup_key(&row.payee) == payee_key
                })
                .map(|row| row.account.as_str())
        })
        .unwrap_or("Expenses:Uncategorized");
    if account == source.account {
        return None;
    }

    let opposite = format!("-{}", fields.amount);
    let (source_amount, counter_amount) = if fields.outflow {
        (opposite, fields.amount.clone())
    } else {
        (fields.amount.clone(), opposite)
    };
    let posting = |account: &str, number| Posting {
        account: account.into(),
        units: Amount {
            currency: fields.currency.clone(),
            number,
        },
        cost: None,
        price: None,
        sell: false,
        lot: None,
    };
    let mut meta = BTreeMap::from([
        (META_SOURCE.into(), SOURCE_EMAIL.into()),
        (META_KIND.into(), fields.kind.as_str().into()),
        ("email_fingerprint".into(), fingerprint.into()),
        (META_BANK_MERCHANT.into(), fields.merchant.clone()),
        ("extractor_id".into(), parsed.extractor_id.clone()),
        ("confidence".into(), parsed.confidence.to_string()),
    ]);
    if !fields.card_last4.is_empty() {
        meta.insert("card_last4".into(), fields.card_last4.clone());
    }
    Some(Op::Create {
        entry: Entry::Transaction {
            date: fields.date,
            flag: Flag::Draft,
            payee: Some(payee.into()),
            narration: format!("Email {}", fields.kind.as_str().replace('_', " ")),
            tags: Vec::new(),
            links: vec![format!("email-{}", &fingerprint[..12])],
            meta,
            postings: vec![
                posting(&source.account, source_amount),
                posting(account, counter_amount),
            ],
        },
    })
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Parsed,
    NeedsReview,
    GmailConfirmation,
}

#[derive(Serialize)]
pub struct ParseResult {
    pub status: Status,
    pub fingerprint: String,
    pub snippet: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub op_body: Option<Op>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gmail_confirmation: Option<GmailConfirmation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_reason: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parsed_fields: Option<Fields>,
}

pub fn parse(input: &EmailInput, lookups: &Lookups) -> ParseResult {
    parse_with(input, lookups, &[templates::embedded()])
}

pub fn parse_with(
    input: &EmailInput,
    lookups: &Lookups,
    extractors: &[&dyn Extractor],
) -> ParseResult {
    let mut email = normalize(input);
    let fingerprint = email.fingerprint();
    email.limit_body();
    let gmail_confirmation = normalize::gmail_confirmation(&email, input);
    if gmail_confirmation.is_some() {
        return ParseResult {
            status: Status::GmailConfirmation,
            fingerprint,
            snippet: String::new(),
            op_body: None,
            gmail_confirmation,
            review_reason: None,
            parsed_fields: None,
        };
    }
    let html = LazyCell::new(|| {
        normalize::alternate_html(input).map(|mut html| {
            html.limit_body();
            html
        })
    });
    let extracted = extractors.iter().find_map(|extractor| {
        extractor
            .extract(&email)
            .map(|parsed| (parsed, &email))
            .or_else(|| {
                let html = html.as_ref()?;
                extractor.extract(html).map(|parsed| (parsed, html))
            })
    });
    let snippet = extracted
        .as_ref()
        .map_or(&email, |(_, rendition)| *rendition)
        .body
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .filter(|c| !c.is_control())
        .take(240)
        .collect();
    let parsed = extracted.map(|(parsed, _)| parsed);
    let op_body = parsed
        .as_ref()
        .and_then(|transaction| map_transaction(transaction, lookups, &fingerprint));
    let review_reason = op_body.is_none().then_some(if parsed.is_some() {
        "account_mapping"
    } else {
        "unmatched_template"
    });
    ParseResult {
        status: if op_body.is_some() {
            Status::Parsed
        } else {
            Status::NeedsReview
        },
        fingerprint,
        snippet,
        op_body,
        gmail_confirmation: None,
        review_reason,
        parsed_fields: parsed.map(|transaction| transaction.fields),
    }
}

#[cfg(test)]
mod tests;
