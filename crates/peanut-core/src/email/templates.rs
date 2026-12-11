use std::{collections::HashSet, sync::LazyLock};

use anyhow::{Context, Result, ensure};
use chrono::{Datelike, NaiveDate};
use regex_lite::Regex;
use serde::Deserialize;

use super::{Extractor, Fields, Kind, NormalizedEmail, ParsedTxn};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TemplateConfig {
    bank: String,
    version: u32,
    sender_domains: Vec<String>,
    subject_regex: String,
    date_formats: Vec<String>,
    amount: AmountLocale,
    patterns: Vec<PatternConfig>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PatternConfig {
    body_regex: String,
    direction: Option<Direction>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Direction {
    Outflow,
    Inflow,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AmountLocale {
    decimal_separator: char,
    grouping_separator: Option<char>,
}

impl AmountLocale {
    fn magnitude(&self, raw: &str) -> Option<String> {
        let raw = raw.trim();
        let raw = raw.strip_prefix(['+', '-', '−']).unwrap_or(raw);
        let (whole, fraction) = match raw.split_once(self.decimal_separator) {
            Some((whole, fraction)) if digits(fraction) && fraction.len() <= 18 => {
                (whole, Some(fraction))
            }
            Some(_) => return None,
            None => (raw, None),
        };
        let whole = if let Some(separator) = self.grouping_separator
            && whole.contains(separator)
        {
            let mut groups = whole.split(separator);
            let first = groups.next()?;
            if !digits(first) || first.len() > 3 {
                return None;
            }
            let mut merged = first.to_owned();
            for group in groups {
                if group.len() != 3 || !digits(group) {
                    return None;
                }
                merged.push_str(group);
            }
            merged
        } else {
            whole.to_owned()
        };
        if !digits(&whole) || whole.len() > 38 {
            return None;
        }
        if whole
            .bytes()
            .chain(fraction.unwrap_or("").bytes())
            .all(|b| b == b'0')
        {
            return None;
        }
        Some(match fraction {
            Some(fraction) => format!("{whole}.{fraction}"),
            None => whole,
        })
    }
}

fn digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())
}

struct Pattern {
    body: Regex,
    direction: Option<Direction>,
}

struct Template {
    config: TemplateConfig,
    subject: Regex,
    patterns: Vec<Pattern>,
    extractor_id: String,
}

impl Template {
    fn compile(config: TemplateConfig) -> Result<Self> {
        ensure!(
            !config.bank.is_empty()
                && config
                    .bank
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                && config.version > 0
                && !config.date_formats.is_empty()
                && !config.sender_domains.is_empty()
                && !config.patterns.is_empty(),
            "invalid template bank, version, formats, domains or patterns"
        );
        ensure!(
            ['.', ','].contains(&config.amount.decimal_separator)
                && config.amount.grouping_separator.is_none_or(|separator| {
                    ['.', ',', ' ', '\'', '\u{2019}'].contains(&separator)
                        && separator != config.amount.decimal_separator
                }),
            "invalid amount locale"
        );
        let subject = Regex::new(&config.subject_regex)?;
        let patterns = config
            .patterns
            .iter()
            .map(|pattern| {
                let body = Regex::new(&pattern.body_regex)?;
                for name in [
                    "amount",
                    "currency",
                    "merchant",
                    "date",
                    "card_last4",
                    "kind",
                ] {
                    ensure!(
                        body.capture_names().any(|capture| capture == Some(name)),
                        "missing capture {name}"
                    );
                }
                Ok(Pattern {
                    body,
                    direction: pattern.direction,
                })
            })
            .collect::<Result<_>>()?;
        let extractor_id = format!("template:{}:v{}", config.bank, config.version);
        Ok(Self {
            config,
            subject,
            patterns,
            extractor_id,
        })
    }

    fn extract(&self, email: &NormalizedEmail) -> Option<ParsedTxn> {
        let domain = email.sender_domain()?;
        if !self
            .config
            .sender_domains
            .iter()
            .any(|candidate| candidate == domain)
            || !self.subject.is_match(&email.subject)
        {
            return None;
        }
        self.patterns
            .iter()
            .find_map(|pattern| self.extract_pattern(pattern, &email.body))
    }

    fn extract_pattern(&self, pattern: &Pattern, body: &str) -> Option<ParsedTxn> {
        let captures = pattern.body.captures(body)?;
        let field = |name| captures.name(name).map(|capture| capture.as_str().trim());
        let merchant = field("merchant")?;
        if merchant.is_empty() || merchant.len() > 4096 || merchant.chars().any(char::is_control) {
            return None;
        }
        let currency = field("currency")?.to_ascii_uppercase();
        if currency.len() != 3 || !currency.bytes().all(|b| b.is_ascii_uppercase()) {
            return None;
        }
        let card_last4 = field("card_last4").unwrap_or_default();
        if !(card_last4.is_empty() || (card_last4.len() == 4 && digits(card_last4))) {
            return None;
        }
        let date = field("date")?;
        let date = self
            .config
            .date_formats
            .iter()
            .find_map(|format| NaiveDate::parse_from_str(date, format).ok())?;
        if !(1..=9999).contains(&date.year()) {
            return None;
        }
        let kind = field("kind")?.parse().ok()?;
        let outflow = match pattern.direction {
            Some(Direction::Outflow) => true,
            Some(Direction::Inflow) => false,
            None => matches!(kind, Kind::Purchase | Kind::AuthHold | Kind::Transfer),
        };
        let amount = self.config.amount.magnitude(field("amount")?)?;
        Some(ParsedTxn {
            fields: Fields {
                bank: self.config.bank.clone(),
                date,
                amount,
                currency,
                merchant: merchant.into(),
                card_last4: card_last4.into(),
                kind,
                outflow,
            },
            confidence: 1.0,
            extractor_id: self.extractor_id.clone(),
        })
    }
}

pub struct Templates(Vec<Template>);

impl Extractor for Templates {
    fn extract(&self, email: &NormalizedEmail) -> Option<ParsedTxn> {
        self.0.iter().find_map(|template| template.extract(email))
    }
}

pub fn embedded() -> &'static Templates {
    static TEMPLATES: LazyLock<Templates> =
        LazyLock::new(|| load().expect("embedded email templates must pass their contract tests"));
    &TEMPLATES
}

fn load() -> Result<Templates> {
    let configs: Vec<TemplateConfig> = serde_json::from_str(include_str!(concat!(
        env!("OUT_DIR"),
        "/email_templates.json"
    )))?;
    let mut banks = HashSet::new();
    let templates = configs
        .into_iter()
        .map(|config| {
            let bank = config.bank.clone();
            ensure!(banks.insert(bank.clone()), "duplicate template bank {bank}");
            Template::compile(config).with_context(|| format!("invalid email template {bank}"))
        })
        .collect::<Result<_>>()?;
    Ok(Templates(templates))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_embedded_templates() {
        assert!(!load().unwrap().0.is_empty());
    }

    #[test]
    fn parses_amount_locale_without_rounding_or_accepting_bad_groups() {
        let locale = AmountLocale {
            decimal_separator: ',',
            grouping_separator: Some('.'),
        };
        for (raw, expected) in [
            ("−1.234,50", Some("1234.50")),
            ("1234,50", Some("1234.50")),
            ("1,01", Some("1.01")),
            ("1.2,00", None),
            ("1,2,3", None),
            ("0,00", None),
        ] {
            assert_eq!(locale.magnitude(raw).as_deref(), expected, "{raw}");
        }
    }
}
