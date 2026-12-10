-- Magic links are bound to the requesting client (PKCE-style): verify must present the verifier
-- whose SHA-256 was stored at request time. Links issued before this migration can no longer be used.
ALTER TABLE magic_links ADD COLUMN code_challenge TEXT NOT NULL DEFAULT '';

-- A refresh retry within the grace window may replace an unused child, so a session can have
-- several (superseded) children. Rebuild without UNIQUE(rotated_from) and record creation time.
CREATE TABLE sessions_v2 (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, device_id TEXT NOT NULL,
  refresh_hash TEXT UNIQUE NOT NULL, expires_at INTEGER NOT NULL,
  family_id TEXT NOT NULL, rotated_from TEXT, revoked_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (user_id, device_id) REFERENCES devices(user_id, id) ON DELETE CASCADE
) STRICT;
INSERT INTO sessions_v2(id,user_id,device_id,refresh_hash,expires_at,family_id,rotated_from,revoked_at)
  SELECT id,user_id,device_id,refresh_hash,expires_at,family_id,rotated_from,revoked_at FROM sessions;
DROP TABLE sessions;
ALTER TABLE sessions_v2 RENAME TO sessions;
CREATE INDEX sessions_family ON sessions(family_id);
CREATE INDEX sessions_parent ON sessions(rotated_from);
CREATE INDEX users_deleting ON users(deleting) WHERE deleting = 1;
