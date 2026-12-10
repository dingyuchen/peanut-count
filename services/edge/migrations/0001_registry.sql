CREATE TABLE users (
  id TEXT PRIMARY KEY, created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  deleting INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE user_emails (
  email TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  verified_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;
CREATE TABLE credentials (
  credential_id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL, sign_count INTEGER NOT NULL, transports TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
) STRICT;
CREATE TABLE magic_links (
  token_hash TEXT PRIMARY KEY, email TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL, used_at INTEGER
) STRICT;
CREATE TABLE devices (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY (user_id, id)
) STRICT;
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, device_id TEXT NOT NULL,
  refresh_hash TEXT UNIQUE NOT NULL, expires_at INTEGER NOT NULL,
  family_id TEXT NOT NULL, rotated_from TEXT UNIQUE, revoked_at INTEGER,
  FOREIGN KEY (user_id, device_id) REFERENCES devices(user_id, id) ON DELETE CASCADE
) STRICT;
CREATE INDEX sessions_family ON sessions(family_id);
CREATE TABLE inbound_aliases (
  token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()), revoked_at INTEGER
) STRICT;
CREATE UNIQUE INDEX active_alias ON inbound_aliases(user_id) WHERE revoked_at IS NULL;
CREATE TABLE allowed_senders (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, domain TEXT NOT NULL,
  PRIMARY KEY (user_id, domain)
) STRICT;
CREATE TABLE challenges (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, challenge TEXT NOT NULL,
  user_id TEXT, device_id TEXT NOT NULL, expires_at INTEGER NOT NULL
) STRICT;
CREATE TABLE rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL) STRICT;
CREATE INDEX challenges_expiry ON challenges(expires_at);
CREATE INDEX magic_expiry ON magic_links(expires_at);
CREATE INDEX rate_expiry ON rate_limits(expires_at);
