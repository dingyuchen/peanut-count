export const schemaV1 = `
CREATE TABLE ledger_ops (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id      TEXT NOT NULL UNIQUE,         -- UUIDv7 from client or ingester
  author     TEXT NOT NULL,                -- device_id | 'email' | 'system'
  body       TEXT NOT NULL,                -- canonical op JSON (post-booking)
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE directives (                  -- materialized; rebuildable from ledger_ops
  id TEXT PRIMARY KEY, type TEXT NOT NULL, date TEXT NOT NULL, flag TEXT,
  payee TEXT, narration TEXT, meta TEXT, links TEXT, tags TEXT,
  status TEXT NOT NULL DEFAULT 'active'    -- active | voided | merged
) STRICT;
CREATE TABLE postings (
  directive_id TEXT NOT NULL, idx INTEGER NOT NULL, account TEXT NOT NULL,
  units_num TEXT NOT NULL, units_ccy TEXT NOT NULL,
  cost_num TEXT, cost_ccy TEXT, price_num TEXT, price_ccy TEXT,
  PRIMARY KEY (directive_id, idx)
) STRICT;
CREATE INDEX postings_account_date ON postings(account);

CREATE TABLE ingest_emails (
  fingerprint TEXT PRIMARY KEY, received_at TEXT NOT NULL, sender TEXT NOT NULL,
  subject TEXT, status TEXT NOT NULL,      -- parsed | needs_review | duplicate | ignored
  directive_id TEXT, raw_r2_key TEXT, expires_at TEXT
) STRICT;

CREATE TABLE merchant_aliases (pattern TEXT PRIMARY KEY, payee TEXT NOT NULL, account TEXT);
CREATE TABLE account_hints   (bank TEXT, card_last4 TEXT, account TEXT NOT NULL, PRIMARY KEY (bank, card_last4));
CREATE TABLE category_rules  (id TEXT PRIMARY KEY, priority INTEGER, match TEXT NOT NULL, account TEXT NOT NULL);
`;

export const schemaV2 = `
ALTER TABLE ingest_emails ADD COLUMN snippet TEXT;
ALTER TABLE ingest_emails ADD COLUMN gmail_code TEXT;
ALTER TABLE ingest_emails ADD COLUMN gmail_link TEXT;
CREATE INDEX ingest_emails_expiry ON ingest_emails(expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX ingest_emails_inbox ON ingest_emails(status, received_at DESC, fingerprint DESC);
`;

export const schemaV3 = `
ALTER TABLE ingest_emails ADD COLUMN review_reason TEXT;
ALTER TABLE ingest_emails ADD COLUMN parsed_fields TEXT;
ALTER TABLE ingest_emails ADD COLUMN raw_fingerprint TEXT;
ALTER TABLE ingest_emails ADD COLUMN attached_original INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX ingest_emails_exact_raw ON ingest_emails(raw_fingerprint) WHERE raw_fingerprint IS NOT NULL;
`;

export const schemaV4 = `
ALTER TABLE ingest_emails ADD COLUMN corrected_fields TEXT;
ALTER TABLE ingest_emails ADD COLUMN canonical_fingerprint TEXT;
CREATE UNIQUE INDEX ingest_emails_recovered_fingerprint ON ingest_emails(canonical_fingerprint)
  WHERE canonical_fingerprint IS NOT NULL;
UPDATE ingest_emails SET status='gmail_confirmation'
  WHERE status='ignored' AND (gmail_code IS NOT NULL OR gmail_link IS NOT NULL);
`;

// The intake decision (email-policy.ts): the policy version that admitted the row, whether it may book, and
// whether its Message-ID was signed. Rows from before have no version and are review-only on reparse.
export const schemaV5 = `
ALTER TABLE ingest_emails ADD COLUMN auth_version INTEGER;
ALTER TABLE ingest_emails ADD COLUMN auth_outcome TEXT;
ALTER TABLE ingest_emails ADD COLUMN auth_message_id INTEGER NOT NULL DEFAULT 0;
`;

// Policy v3 (email-policy.ts) may admit mail whose Date is unsigned when a signed Message-ID keys deduplication.
// Such a Date is withheld from the core, at intake and on reparse.
export const schemaV6 = `
ALTER TABLE ingest_emails ADD COLUMN auth_date INTEGER NOT NULL DEFAULT 0;
`;

// Matcher activity (C4 GET /v1/activity) and per template/merchant merge counts (PLAN §12).
export const schemaV7 = `
CREATE TABLE activity (
  id TEXT PRIMARY KEY,                     -- auto_merge: the merge op; auto_categorize: the email entry
  kind TEXT NOT NULL,                      -- auto_merge | auto_categorize
  seq INTEGER NOT NULL UNIQUE,             -- ledger_ops.seq of that op; orders the feed
  trigger_op TEXT,                         -- auto_merge: the create the matcher merged
  directive_id TEXT NOT NULL,              -- auto_merge: keep; auto_categorize: the entry
  summary TEXT NOT NULL,
  undo TEXT,                               -- the op body that undoes it
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX activity_trigger ON activity(trigger_op) WHERE trigger_op IS NOT NULL;
CREATE TABLE merge_stats (
  template TEXT NOT NULL, merchant TEXT NOT NULL,
  auto_merges INTEGER NOT NULL DEFAULT 0, auto_unmerges INTEGER NOT NULL DEFAULT 0, unmerges INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (template, merchant)
) STRICT;
`;
