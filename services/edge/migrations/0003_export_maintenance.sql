ALTER TABLE users ADD COLUMN deletion_started_at INTEGER;
ALTER TABLE users ADD COLUMN deletion_attempted_at INTEGER;
-- Earlier deployments did not record when deletion began.
UPDATE users SET deletion_started_at = unixepoch() WHERE deleting = 1;
DROP INDEX users_deleting;
CREATE INDEX users_deleting ON users(deletion_attempted_at, id) WHERE deleting = 1;
CREATE INDEX users_deletion_age ON users(deletion_started_at) WHERE deleting = 1;
CREATE INDEX users_active ON users(id) WHERE deleting = 0;

CREATE TABLE export_scan (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  after_id TEXT NOT NULL
) STRICT;
