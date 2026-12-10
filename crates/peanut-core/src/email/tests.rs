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

#[test]
fn unwraps_gmail_outlook_and_apple_mail() {
    let mut gmail = input(&format!(
        "Note\r\n\r\n---------- Forwarded message ---------\r\n> From: Example Bank <alert@example-bank.test>\r\n> Date: 2026-12-09\r\n> Subject: Example Bank card alert\r\n> Message-ID: <txn-1@example-bank.test>\r\n> To: user@example.test\r\n>\r\n> {}",
        ORIGINAL.replace('\n', "\r\n> ")
    ));
    let outlook = input(&format!(
        "FYI\n________________________________\nFrom: alert@example-bank.test\nSent: 2026-12-09\nTo: user@example.test\nSubject: Example Bank card alert\nMessage-Id: txn-1@example-bank.test\n\n{ORIGINAL}"
    ));
    let apple = input(&format!(
        "Begin forwarded message:\n\nFrom: alert@example-bank.test\nSubject: Example Bank card alert\nDate: 2026-12-09\nTo: user@example.test\nMessage-ID: <txn-1@example-bank.test>\n\n{ORIGINAL}"
    ));
    let expected = NormalizedEmail {
        from: "alert@example-bank.test".into(),
        subject: "Example Bank card alert".into(),
        date: Some("2026-12-09".into()),
        message_id: Some("<txn-1@example-bank.test>".into()),
        body: ORIGINAL.into(),
        forwarded: true,
    };
    for mail in [&gmail, &outlook, &apple] {
        assert_eq!(normalize(mail), expected);
    }

    gmail.text = Some(
        gmail
            .text
            .unwrap()
            .replace("> Message-ID: <txn-1@example-bank.test>\r\n", ""),
    );
    assert_eq!(normalize(&gmail).message_id, None);
    assert!(!normalize(&input("From: Free text\nSubject: Incomplete\n")).forwarded);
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
fn fingerprint_uses_original_id_and_canonical_body() {
    let direct = EmailInput {
        from: "Alert@EXAMPLE-BANK.TEST".into(),
        message_id: Some("txn-1@example-bank.test".into()),
        text: Some("  One\tword\r\nTwo  ".into()),
        ..EmailInput::default()
    };
    let forward = input(
        "Begin forwarded message:\nFrom: alert@example-bank.test\nSubject: Alert\nDate: 2026-12-09\nMessage-ID: <txn-1@example-bank.test>\n\nOne word Two\n",
    );
    assert_eq!(
        normalize(&direct).fingerprint(),
        normalize(&forward).fingerprint()
    );
    assert_ne!(
        normalize(&input("Different body")).fingerprint(),
        normalize(&direct).fingerprint()
    );
    let different_id = EmailInput {
        message_id: Some("txn-2@example-bank.test".into()),
        ..direct
    };
    assert_ne!(
        normalize(&different_id).fingerprint(),
        normalize(&forward).fingerprint()
    );

    let mut missing = input(
        "Begin forwarded message:\nFrom: alert@example-bank.test\nSubject: Alert\nDate: 2026-12-09\n\nOne word Two\n",
    );
    let fingerprint = normalize(&missing).fingerprint();
    missing.message_id = Some("other-wrapper@example.test".into());
    assert_eq!(normalize(&missing).fingerprint(), fingerprint);
    missing.text = missing
        .text
        .map(|text| text.replace("2026-12-09", "2026-12-10"));
    assert_ne!(normalize(&missing).fingerprint(), fingerprint);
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
        subject: "(#123456789) Gmail Forwarding Confirmation".into(),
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
