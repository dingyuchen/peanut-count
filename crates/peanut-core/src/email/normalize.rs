use std::sync::LazyLock;

use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const MAX_PARSE_BODY: usize = 64 * 1024;
const MAX_HEADER_LINES: usize = 30;
const MAX_HEADER_BYTES: usize = 8 * 1024;

/// Parsed MIME fields. The caller handles MIME transfer encodings and discards attachments.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct EmailInput {
    pub from: String,
    pub to: Vec<String>,
    pub subject: String,
    pub date: Option<String>,
    pub message_id: Option<String>,
    pub text: Option<String>,
    pub html: Option<String>,
    pub headers: Vec<Header>,
    /// The MIME parser recovered these fields from an attached original.
    pub forwarded: bool,
}

#[derive(Debug, Deserialize)]
pub struct Header {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct NormalizedEmail {
    pub from: String,
    pub subject: String,
    pub date: Option<String>,
    pub message_id: Option<String>,
    pub body: String,
    pub forwarded: bool,
}

impl NormalizedEmail {
    pub fn sender_domain(&self) -> Option<&str> {
        self.from.rsplit_once('@').map(|(_, domain)| domain)
    }

    pub fn fingerprint(&self) -> String {
        let mut hash = Sha256::new();
        if let Some(id) = &self.message_id {
            hash.update(id);
        } else {
            // Inline forwards may omit the original Message-ID. Scope their body to
            // the original headers so common boilerplate cannot collide across senders.
            for field in [
                self.from.as_str(),
                self.date.as_deref().unwrap_or(""),
                &self.subject,
            ] {
                hash.update(field);
                hash.update([0]);
            }
        }
        let mut words = self.body.split_whitespace();
        if let Some(first) = words.next() {
            hash.update(first);
            for word in words {
                hash.update(b" ");
                hash.update(word);
            }
        }
        format!("{:x}", hash.finalize())
    }

    pub(super) fn limit_body(&mut self) {
        self.body.truncate(body_prefix(&self.body).len());
    }
}

pub fn normalize(input: &EmailInput) -> NormalizedEmail {
    let text = plain_text(input)
        .map(str::to_owned)
        .or_else(|| input.html.as_deref().map(html_to_text))
        .unwrap_or_default();
    normalize_body(input, text)
}

pub(super) fn alternate_html(input: &EmailInput) -> Option<NormalizedEmail> {
    plain_text(input)?;
    let html = input.html.as_deref()?;
    Some(normalize_body(input, html_to_text(html)))
}

fn plain_text(input: &EmailInput) -> Option<&str> {
    input.text.as_deref().filter(|s| !s.trim().is_empty())
}

fn normalize_body(input: &EmailInput, text: String) -> NormalizedEmail {
    let mut email = NormalizedEmail {
        from: mailbox(&input.from).unwrap_or_default(),
        subject: input.subject.trim().to_owned(),
        date: input.date.clone(),
        message_id: input
            .message_id
            .as_deref()
            .and_then(message_id)
            .or_else(|| {
                input
                    .headers
                    .iter()
                    .find(|h| h.key.eq_ignore_ascii_case("message-id"))
                    .and_then(|h| message_id(&h.value))
            }),
        body: text.replace("\r\n", "\n").replace('\r', "\n"),
        forwarded: input.forwarded,
    };
    // Bound nested wrappers, withholding the outer ID whenever an original ID is absent.
    for _ in 0..8 {
        let Some(original) = unwrap(&email) else {
            break;
        };
        email = original;
    }
    email.body = email
        .body
        .lines()
        .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_owned();
    email
}

static ADDRESS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^[a-z0-9.!#$%&'*+/=?^`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$")
        .expect("email address pattern")
});

fn mailbox(value: &str) -> Option<String> {
    let value = value.trim();
    let address = value
        .rsplit_once('<')
        .and_then(|(_, address)| address.strip_suffix('>'))
        .unwrap_or(value)
        .trim();
    ADDRESS
        .is_match(address)
        .then(|| address.to_ascii_lowercase())
}

fn message_id(value: &str) -> Option<String> {
    let value = value.trim().trim_start_matches('<').trim_end_matches('>');
    (!value.is_empty()
        && !value.contains(|c: char| c.is_whitespace() || c.is_control() || "<>".contains(c)))
    .then(|| format!("<{value}>"))
}

static WRAPPER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:-+\s*(?:forwarded|original) message\s*-*|begin forwarded message:)$")
        .expect("forward wrapper pattern")
});
static FORWARD_SUBJECT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^fw(?:d)?:").expect("forward subject pattern"));

fn body_prefix(body: &str) -> &str {
    let mut end = body.len().min(MAX_PARSE_BODY);
    while !body.is_char_boundary(end) {
        end -= 1;
    }
    &body[..end]
}

fn from_header(line: &str) -> bool {
    line.trim_start()
        .get(..5)
        .is_some_and(|name| name.eq_ignore_ascii_case("from:"))
}

fn unwrap(email: &NormalizedEmail) -> Option<NormalizedEmail> {
    let prefix = body_prefix(&email.body);
    let search = if prefix.len() < email.body.len() {
        &prefix[..=prefix.rfind('\n')?]
    } else {
        prefix
    };
    let mut offset = 0;
    let lines: Vec<_> = search
        .split_inclusive('\n')
        .map(|line| {
            let start = offset;
            offset += line.len();
            (start, line.trim_end_matches('\n'))
        })
        .collect();
    let forwarded_subject = FORWARD_SUBJECT.is_match(&email.subject);
    let mut index = 0;
    while let Some(&(_, line)) = lines.get(index) {
        let (text, _) = unquote(line);
        let marker = WRAPPER.is_match(text.trim());
        if !(marker || (forwarded_subject && from_header(text))) {
            index += 1;
            continue;
        }
        if marker {
            index += 1;
            while lines
                .get(index)
                .is_some_and(|(_, line)| unquote(line).0.trim().is_empty())
            {
                index += 1;
            }
        }
        let (from, depth) = unquote(lines.get(index)?.1);
        if !from_header(from) {
            continue;
        }
        let (original, resume) = original_headers(&email.body, &lines, index, depth);
        if original.is_some() {
            return original;
        }
        index = resume.max(index + 1);
    }
    None
}

fn unquote(line: &str) -> (&str, usize) {
    let mut text = line.trim_start();
    let mut depth = 0;
    while let Some(rest) = text.strip_prefix('>') {
        depth += 1;
        text = rest.trim_start();
    }
    (text, depth)
}

fn strip_quotes(mut line: &str, depth: usize) -> &str {
    for _ in 0..depth {
        let Some(rest) = line.trim_start().strip_prefix('>') else {
            break;
        };
        line = rest.strip_prefix(' ').unwrap_or(rest);
    }
    line
}

fn original_headers(
    body: &str,
    lines: &[(usize, &str)],
    start: usize,
    depth: usize,
) -> (Option<NormalizedEmail>, usize) {
    let mut headers: Vec<(&str, String)> = Vec::new();
    let mut body_start = lines.len();
    for (index, &(offset, line)) in lines.iter().enumerate().skip(start) {
        if index - start >= MAX_HEADER_LINES
            || offset - lines[start].0 + line.len() > MAX_HEADER_BYTES
        {
            return (None, index);
        }
        let line = strip_quotes(line, depth);
        if line.trim().is_empty() {
            body_start = index + 1;
            break;
        }
        // A second From starts a new candidate and is examined by the outer scan.
        if index > start && from_header(line) {
            body_start = index;
            break;
        }
        if let Some((key, value)) = line.split_once(':')
            && [
                "from",
                "date",
                "sent",
                "subject",
                "message-id",
                "to",
                "cc",
                "reply-to",
            ]
            .iter()
            .any(|name| key.eq_ignore_ascii_case(name))
        {
            headers.push((key, value.trim().into()));
        } else if line.starts_with([' ', '\t'])
            && let Some((_, value)) = headers.last_mut()
        {
            value.push(' ');
            value.push_str(line.trim());
        } else {
            body_start = index;
            break;
        }
    }
    let header = |name: &str| {
        headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    };
    let original = (|| {
        let from = mailbox(header("from")?)?;
        let subject = header("subject")?.into();
        let date = Some(header("date").or_else(|| header("sent"))?.into());
        let offset = lines.get(body_start).map_or_else(
            || {
                lines.last().map_or(0, |(offset, line)| {
                    (offset + line.len() + 1).min(body.len())
                })
            },
            |(offset, _)| *offset,
        );
        Some(NormalizedEmail {
            from,
            subject,
            date,
            message_id: header("message-id").and_then(message_id),
            body: body[offset..]
                .lines()
                .map(|line| strip_quotes(line, depth))
                .collect::<Vec<_>>()
                .join("\n"),
            forwarded: true,
        })
    })();
    (original, body_start)
}

static HTML_TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)<!--.*?(?:-->|\z)|<(?:head|script|style)\b[^>]*>.*?(?:</(?:head|script|style)\s*>|\z)|<(/?)([a-z][a-z0-9]*)\b(?:[^>"']|"[^"]*"|'[^']*')*>|<![^>]*>"#)
        .expect("HTML token pattern")
});

fn html_to_text(html: &str) -> String {
    let mut text = String::new();
    let mut end = 0;
    for tag in HTML_TOKEN.captures_iter(html) {
        let full = tag.get(0).expect("full HTML match");
        // Source whitespace is not a rendered line break.
        let chunk = html_escape::decode_html_entities(&html[end..full.start()]);
        text.extend(chunk.chars().map(|c| {
            if matches!(c, '\n' | '\r' | '\t') {
                ' '
            } else {
                c
            }
        }));
        if let Some(name) = tag.get(2) {
            match name.as_str().to_ascii_lowercase().as_str() {
                "br" | "p" | "div" | "tr" | "li" | "hr" | "blockquote" | "section" | "table"
                | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                    // Consecutive block tags collapse, while an explicit <br><br> survives.
                    if name.as_str().eq_ignore_ascii_case("br")
                        || !text.trim_end_matches(' ').ends_with('\n')
                    {
                        text.push('\n');
                    }
                }
                "td" | "th" => text.push(' '),
                _ => {}
            }
        }
        end = full.end();
    }
    text.push_str(&html_escape::decode_html_entities(&html[end..]));
    // Formatting indentation in the HTML source is not a folded forward header.
    text.lines().map(str::trim).collect::<Vec<_>>().join("\n")
}

#[derive(Debug, Serialize)]
pub struct GmailConfirmation {
    pub code: String,
    pub link: String,
}

static GMAIL_SUBJECT_CODE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\(#([0-9]{4,12})\)").expect("Gmail subject pattern"));
static GMAIL_LINK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"https://(?:mail|mail-settings)\.google\.com/mail/(?:ca/)?vf-[A-Za-z0-9_%@.-]+")
        .expect("Gmail link pattern")
});

pub fn gmail_confirmation(email: &NormalizedEmail, raw: &EmailInput) -> Option<GmailConfirmation> {
    if email.forwarded || email.from != "forwarding-noreply@google.com" {
        return None;
    }
    let code = GMAIL_SUBJECT_CODE
        .captures(&email.subject)?
        .get(1)?
        .as_str()
        .to_owned();
    let link = GMAIL_LINK
        .find(&email.body)
        .map(|m| m.as_str().to_owned())
        .or_else(|| {
            let html = html_escape::decode_html_entities(body_prefix(raw.html.as_deref()?));
            GMAIL_LINK.find(&html).map(|m| m.as_str().to_owned())
        })?;
    Some(GmailConfirmation {
        code,
        link: link.trim_end_matches('.').into(),
    })
}
