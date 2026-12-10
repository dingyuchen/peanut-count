use serde_json::{Value, json};

use super::*;

fn input(body: &str) -> EmailInput {
    EmailInput {
        from: "Fixture User <user@example.test>".into(),
        subject: "Fwd: Example Bank card alert".into(),
        date: Some("2026-12-10T12:00:00Z".into()),
        message_id: Some("<wrapper@example.test>".into()),
        text: Some(body.into()),
        ..EmailInput::default()
    }
}

const ORIGINAL: &str =
    "Kind: purchase\nDate: 2026-12-09\nMerchant: Fictional Mart\nAmount: SGD 12.40\nCard: ****4242";

fn inline_forwards() -> [(EmailInput, &'static str); 3] {
    let gmail = input(&format!(
        "Note\r\n\r\n---------- Forwarded message ---------\r\n> From: Example Bank <alert@example-bank.test>\r\n> Date: Wed, Dec 9, 2026 at 9:30 AM\r\n> Subject: Example Bank card alert\r\n> To: user@example.test\r\n>\r\n> {}",
        ORIGINAL.replace('\n', "\r\n> ")
    ));
    let outlook = input(&format!(
        "FYI\n________________________________\nFrom: alert@example-bank.test\nSent: Wednesday, December 9, 2026 9:30 AM\nTo: user@example.test\nSubject: Example Bank card alert\n\n{ORIGINAL}"
    ));
    let apple = input(&format!(
        "Begin forwarded message:\n\nFrom: alert@example-bank.test\nSubject: Example Bank card alert\nDate: December 9, 2026 at 9:30:00 AM SGT\nTo: user@example.test\n\n{ORIGINAL}"
    ));
    [
        (gmail, "Wed, Dec 9, 2026 at 9:30 AM"),
        (outlook, "Wednesday, December 9, 2026 9:30 AM"),
        (apple, "December 9, 2026 at 9:30:00 AM SGT"),
    ]
}

#[test]
fn unwraps_realistic_gmail_outlook_and_apple_mail_headers() {
    for (mail, date) in inline_forwards() {
        assert_eq!(
            normalize(&mail),
            NormalizedEmail {
                from: "alert@example-bank.test".into(),
                subject: "Example Bank card alert".into(),
                date: Some(date.into()),
                message_id: None,
                body: ORIGINAL.into(),
                forwarded: true,
            }
        );
    }
    assert!(!normalize(&input("From: Free text\nSubject: Incomplete\n")).forwarded);
}

#[test]
fn bounds_hostile_forward_header_scans_and_template_input() {
    let start = std::time::Instant::now();
    let mut mail = input(&"From: x\n".repeat(64 * 1024));
    let normalized = normalize(&mail);
    assert!(!normalized.forwarded);
    assert!(start.elapsed() < std::time::Duration::from_secs(2));

    let tail = "x".repeat(70 * 1024);
    mail.text = Some(format!(
        "From: bogus@example.test\n{}\nFrom: alert@example-bank.test\nSent: Wednesday, December 9, 2026 9:30 AM\nSubject: Example Bank card alert\n\n{ORIGINAL}\n{tail}",
        " folded header\n".repeat(35),
    ));
    let normalized = normalize(&mail);
    assert!(normalized.forwarded);
    assert!(normalized.body.ends_with(&tail));
    let first = parse(&mail, &Lookups::default()).fingerprint;
    mail.text.as_mut().unwrap().push('y');
    assert_ne!(parse(&mail, &Lookups::default()).fingerprint, first);

    struct BoundedExtractor;
    impl Extractor for BoundedExtractor {
        fn extract(&self, email: &NormalizedEmail) -> Option<ParsedTxn> {
            assert!(email.body.len() <= 64 * 1024);
            None
        }
    }
    parse_with(&mail, &Lookups::default(), &[&BoundedExtractor]);

    let oversized_header = input(&format!(
        "From: alert@example-bank.test\nSubject: Example Bank card alert\nSent: Wednesday, December 9, 2026 9:30 AM\nTo: {}\n\n{ORIGINAL}",
        "a".repeat(8 * 1024),
    ));
    assert!(!normalize(&oversized_header).forwarded);
}

#[test]
fn chooses_plain_text_and_strips_html_when_needed() {
    let mut mail = input("  Plain\ttext  ");
    mail.html = Some("<head><title>hidden</title></head><p>A&nbsp;&amp; B<br data-x='>'>Line 2</p><script>ignore me</script><!-- ignored -->".into());
    assert_eq!(normalize(&mail).body, "Plain text");
    mail.text = Some(" \n ".into());
    assert_eq!(normalize(&mail).body, "A & B\nLine 2");
}

#[test]
fn fingerprint_is_stable_for_the_same_id_and_canonical_body() {
    let direct = EmailInput {
        from: "Alert@EXAMPLE-BANK.TEST".into(),
        message_id: Some("txn-1@example-bank.test".into()),
        text: Some("  One\tword\r\nTwo  ".into()),
        ..EmailInput::default()
    };
    let same = EmailInput {
        message_id: Some("<txn-1@example-bank.test>".into()),
        text: Some("One word Two".into()),
        ..EmailInput::default()
    };
    assert_eq!(
        normalize(&direct).fingerprint(),
        normalize(&same).fingerprint()
    );
    let different_id = EmailInput {
        message_id: Some("txn-2@example-bank.test".into()),
        ..direct
    };
    assert_ne!(
        normalize(&different_id).fingerprint(),
        normalize(&same).fingerprint()
    );
    let different_body = EmailInput {
        text: Some("Other transaction".into()),
        ..same
    };
    assert_ne!(
        normalize(&different_id).fingerprint(),
        normalize(&different_body).fingerprint()
    );
}

#[test]
fn different_forward_styles_have_different_hard_fingerprints() {
    let mut direct = direct_alert();
    direct.message_id = Some("txn-1@example-bank.test".into());
    let mut fingerprints = std::collections::HashSet::from([normalize(&direct).fingerprint()]);
    for (mut forward, _) in inline_forwards() {
        let original = normalize(&forward).fingerprint();
        assert!(fingerprints.insert(original.clone()));
        forward.message_id = Some("another-wrapper@example.test".into());
        assert_eq!(normalize(&forward).fingerprint(), original);
    }
}

fn direct_alert() -> EmailInput {
    EmailInput {
        from: "alert@example-bank.test".into(),
        subject: "Example Bank card alert".into(),
        text: Some(ORIGINAL.into()),
        ..EmailInput::default()
    }
}

#[test]
fn matches_sender_and_subject_and_validates_template_fields() {
    let mut mail = direct_alert();
    let templates = templates::embedded();
    let parsed = templates.extract(&normalize(&mail)).unwrap();
    assert_eq!(parsed.fields.kind, Kind::Purchase);
    assert_eq!(parsed.fields.currency, "SGD");
    assert_eq!(parsed.fields.amount, "12.40");
    assert_eq!(parsed.fields.card_last4, "4242");
    assert_eq!(parsed.extractor_id, "template:example-bank:v1");
    for (from, subject, body) in [
        (
            "alert@sub.example-bank.test",
            "Example Bank card alert",
            ORIGINAL.to_owned(),
        ),
        (
            "alert@other.test",
            "Example Bank card alert",
            ORIGINAL.to_owned(),
        ),
        (
            "alert@example-bank.test",
            "Some other subject",
            ORIGINAL.to_owned(),
        ),
        (
            "alert@example-bank.test",
            "Example Bank card alert",
            ORIGINAL.replace("12.40", "1,2.40"),
        ),
        (
            "alert@example-bank.test",
            "Example Bank card alert",
            ORIGINAL.replace("2026-12-09", "2026-02-30"),
        ),
        (
            "alert@example-bank.test",
            "Example Bank card alert",
            ORIGINAL.replace("4242", "424"),
        ),
    ] {
        mail.from = from.into();
        mail.subject = subject.into();
        mail.text = Some(body);
        assert!(templates.extract(&normalize(&mail)).is_none());
    }
}

#[test]
fn maps_accounts_in_priority_order() {
    let mail = direct_alert();
    let mut lookups: Lookups = serde_json::from_value(json!({
        "account_hints": [
            {"bank":"example-bank", "card_last4":"", "account":"Assets:Bank"},
            {"bank":"example-bank", "card_last4":"4242", "account":"Liabilities:Card"}
        ],
        "category_rules": [
            {"id":"first", "priority":1, "match":"mart", "account":"Expenses:Low"},
            {"id":"z-tied", "priority":10, "match":"mart", "account":"Expenses:Tied"},
            {"id":"a-tied", "priority":10, "match":"FICTIONAL  MART", "account":"Expenses:Rule"}
        ],
        "merchant_aliases": [{"pattern":"fictional mart","payee":"Generic Shop","account":"Expenses:Alias"}],
        "payee_history": [
            {"payee":"Generic Shop", "source_account":"Assets:Other", "account":"Expenses:Other"},
            {"payee":"Generic Shop", "source_account":"Liabilities:Card", "account":"Expenses:History"}
        ]
    })).unwrap();
    let body = |lookups: &Lookups| json!(parse(&mail, lookups).op_body.unwrap())["entry"].clone();
    let counter = |entry: Value| entry["postings"][1]["account"].as_str().unwrap().to_owned();
    let entry = body(&lookups);
    assert_eq!(entry["postings"][0]["account"], "Liabilities:Card");
    assert_eq!(entry["postings"][0]["units"]["number"], "-12.40");
    assert_eq!(entry["payee"], "Generic Shop");
    assert_eq!(entry["flag"], "!");
    assert_eq!(entry["meta"]["source"], "email");
    assert_eq!(counter(entry), "Expenses:Rule");
    lookups.category_rules.clear();
    assert_eq!(counter(body(&lookups)), "Expenses:Alias");
    lookups.merchant_aliases[0].account = None;
    assert_eq!(counter(body(&lookups)), "Expenses:History");
    lookups.payee_history.clear();
    assert_eq!(counter(body(&lookups)), "Expenses:Uncategorized");
    lookups.account_hints.pop();
    assert_eq!(body(&lookups)["postings"][0]["account"], "Assets:Bank");
    lookups.account_hints.clear();
    assert!(matches!(parse(&mail, &lookups).status, Status::NeedsReview));
}

#[test]
fn ordered_model_fallback_always_creates_a_draft() {
    struct Model(bool);
    impl Extractor for Model {
        fn extract(&self, email: &NormalizedEmail) -> Option<ParsedTxn> {
            if !self.0 {
                return None;
            }
            templates::embedded()
                .extract(email)
                .map(|parsed| ParsedTxn {
                    fields: parsed.fields,
                    confidence: 0.95,
                    extractor_id: "model:fixture".into(),
                })
        }
    }
    let lookups = Lookups {
        account_hints: vec![AccountHint {
            bank: "example-bank".into(),
            card_last4: "4242".into(),
            account: "Assets:Bank".into(),
        }],
        ..Lookups::default()
    };
    let result = parse_with(
        &direct_alert(),
        &lookups,
        &[&Model(false), &Model(true), templates::embedded()],
    );
    let entry = &json!(result.op_body.unwrap())["entry"];
    assert_eq!(entry["flag"], "!");
    assert_eq!(entry["meta"]["extractor_id"], "model:fixture");
    assert_eq!(entry["meta"]["confidence"], "0.95");
}

#[test]
fn gmail_confirmation_requires_direct_google_message_and_google_link() {
    let mut mail = EmailInput {
        from: "forwarding-noreply@google.com".into(),
        subject: "(#123456789) Gmail – Bestätigung der Weiterleitung".into(),
        html: Some("<p>Review <a href=\"https://mail-settings.google.com/mail/vf-placeholder\">request</a></p>".into()),
        ..EmailInput::default()
    };
    let confirmation = parse(&mail, &Lookups::default())
        .gmail_confirmation
        .unwrap();
    assert_eq!(confirmation.code, "123456789");
    assert_eq!(
        confirmation.link,
        "https://mail-settings.google.com/mail/vf-placeholder"
    );
    mail.html = Some(
        "<a href=\"https://mail-settings.google.com.invalid/mail/vf-placeholder\">click me</a>"
            .into(),
    );
    assert!(
        parse(&mail, &Lookups::default())
            .gmail_confirmation
            .is_none()
    );
}

#[test]
fn extracts_html_when_plain_text_is_a_stub_and_omits_absent_card_metadata() {
    let mut mail = direct_alert();
    mail.text = Some("Please view this email in your browser.".into());
    let alert = ORIGINAL.lines().take(4).collect::<Vec<_>>().join("<br>");
    mail.html = Some(format!("<p>{alert}</p>"));

    let missing = parse(&mail, &Lookups::default());
    assert_eq!(missing.review_reason, Some("account_mapping"));
    assert!(missing.snippet.contains("Fictional Mart"));
    assert_eq!(missing.parsed_fields.unwrap().amount, "12.40");

    let lookups = Lookups {
        account_hints: vec![AccountHint {
            bank: "example-bank".into(),
            card_last4: String::new(),
            account: "Assets:Bank".into(),
        }],
        ..Lookups::default()
    };
    let mapped = parse(&mail, &lookups);
    assert_eq!(mapped.fingerprint, missing.fingerprint);
    assert!(
        json!(mapped.op_body)["entry"]["meta"]
            .get("card_last4")
            .is_none()
    );
}
