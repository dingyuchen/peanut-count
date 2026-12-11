import type { AuthenticatorTransport, WebAuthnCredential } from '@simplewebauthn/server'
import { HttpError, unauthorized } from './http'
import { isMailboxProvider } from './mailbox-domains'
import { decode, encode, hash, now, randomToken, type Identity } from './tokens'

// Per token and hour. The authenticated (booking) budget lives in the ledger DO, where it is debited once per
// distinct message; see UserLedger.ingestEmail.
export const inboundAttempts = 3000
export const inboundKeyLookups = 100
const inboundRejections = 1000

type Credential = { credential_id: string; user_id: string; public_key: string; sign_count: number; transports: string }
type Session = { id: string; user_id: string; device_id: string }
type Challenge = { kind: string; user_id: string | null; device_id: string; challenge: string }
const aliasToken = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
const sessionLifetime = 30 * 86400
// A refresh retried within this many seconds, before its replacement was ever used, is not treated as reuse.
export const refreshGrace = 60

export class Registry {
  constructor(private db: D1Database) {}
  private query(sql: string, ...args: (string | number | null)[]) {
    return this.db.prepare(sql).bind(...args)
  }

  async limit(email: string, ip: string) {
    const t = now()
    const keys = await Promise.all(['email:' + email, 'ip:' + ip].map(hash))
    const [, address, origin] = await this.db.batch<{ count: number }>([
      this.query('DELETE FROM rate_limits WHERE expires_at <= ?', t),
      ...keys.map(key => this.query(`INSERT INTO rate_limits(key,count,expires_at) VALUES(?,1,?)
        ON CONFLICT(key) DO UPDATE SET count=count+1 RETURNING count`, key, t + 900)),
    ])
    if (address.results[0].count > 5 || origin.results[0].count > 20)
      throw new HttpError(429, 'rate_limited', 'Too many link requests')
  }

  // codeChallenge is base64url(SHA-256(verifier)); only the client holding the verifier can redeem the link.
  async saveLink(token: string, email: string, linkedUser: string | null, codeChallenge: string) {
    await this.db.batch([
      this.query('DELETE FROM magic_links WHERE expires_at <= ?', now()),
      this.query('INSERT INTO magic_links(token_hash,email,user_id,expires_at,code_challenge) VALUES(?,?,?,?,?)',
        await hash(token), email, linkedUser, now() + 900, codeChallenge),
    ])
  }
  // A wrong verifier does not consume the link.
  async consumeLink(token: string, verifier: string, linkedUser: string | null) {
    const t = now()
    const link = await this.query(`UPDATE magic_links SET used_at=? WHERE token_hash=? AND code_challenge=? AND expires_at>?
      AND used_at IS NULL AND (user_id IS NULL OR user_id=?) RETURNING email,user_id`, t, await hash(token), await hash(verifier), t, linkedUser)
      .first<{ email: string; user_id: string | null }>()
    return link ?? unauthorized()
  }

  private newUser(id: string) {
    return [this.query('INSERT INTO users(id) VALUES(?)', id),
      this.query('INSERT INTO inbound_aliases(token,user_id) VALUES(?,?)', aliasToken(), id)]
  }
  async ensureSmokeUser(id: string) {
    await this.db.batch([
      this.query('INSERT INTO users(id) VALUES(?) ON CONFLICT(id) DO NOTHING', id),
      this.query('INSERT INTO inbound_aliases(token,user_id) VALUES(?,?) ON CONFLICT(user_id) WHERE revoked_at IS NULL DO NOTHING', aliasToken(), id),
    ])
  }
  async verifiedEmailUser(email: string, linkedUser: string | null) {
    const id = linkedUser ?? crypto.randomUUID()
    // Check and create together. Concurrent verifications of one email resolve to the same account.
    await this.db.batch([
      ...(!linkedUser ? [
        this.query('INSERT INTO users(id) SELECT ? WHERE NOT EXISTS(SELECT 1 FROM user_emails WHERE email=?)', id, email),
        this.query('INSERT INTO inbound_aliases(token,user_id) SELECT ?,id FROM users WHERE id=?', aliasToken(), id),
      ] : []),
      this.query('INSERT INTO user_emails(email,user_id) VALUES(?,?) ON CONFLICT(email) DO NOTHING', email, id),
    ])
    const user = await this.query('SELECT user_id FROM user_emails WHERE email=?', email).first<string>('user_id')
    if (!user || (linkedUser && linkedUser !== user)) throw new HttpError(409, 'email_in_use', 'Address already registered')
    return user
  }
  async saveChallenge(kind: string, challenge: string, user: string | null, device: string) {
    const id = randomToken()
    await this.db.batch([
      this.query('DELETE FROM challenges WHERE expires_at <= ?', now()),
      this.query('INSERT INTO challenges(id,kind,challenge,user_id,device_id,expires_at) VALUES(?,?,?,?,?,?)',
        id, kind, challenge, user, device, now() + 300),
    ])
    return id
  }
  async consumeChallenge(id: string, kind: string) {
    return await this.query('DELETE FROM challenges WHERE id=? AND kind=? AND expires_at>? RETURNING *', id, kind, now())
      .first<Challenge>() ?? unauthorized()
  }
  async saveCredential(user: string, create: boolean, c: WebAuthnCredential) {
    await this.db.batch([
      ...(create ? this.newUser(user) : []),
      this.query('INSERT INTO credentials(credential_id,user_id,public_key,sign_count,transports) VALUES(?,?,?,?,?)',
        c.id, user, encode(c.publicKey), c.counter, JSON.stringify(c.transports ?? [])),
    ])
  }
  async getCredential(id: string) {
    const row = await this.query('SELECT * FROM credentials WHERE credential_id=?', id).first<Credential>()
    if (!row) unauthorized()
    const credential: WebAuthnCredential = { id, publicKey: decode(row.public_key), counter: row.sign_count,
      transports: JSON.parse(row.transports) as AuthenticatorTransport[] }
    return { user: row.user_id, credential }
  }
  async updateCounter(id: string, before: number, after: number) {
    const update = await this.query('UPDATE credentials SET sign_count=? WHERE credential_id=? AND sign_count=?', after, id, before).run()
    if (!update.meta.changes) unauthorized()
  }

  async createSession(user: string, device: string, refresh: string): Promise<Session> {
    const id = crypto.randomUUID()
    const [, session] = await this.db.batch([
      this.query('INSERT OR IGNORE INTO devices(user_id,id) VALUES(?,?)', user, device),
      this.query(`INSERT INTO sessions(id,user_id,device_id,refresh_hash,expires_at,family_id,created_at)
        SELECT ?,id,?,?,?,?,? FROM users WHERE id=? AND deleting=0`, id, device, await hash(refresh), now() + sessionLifetime, id, now(), user),
    ])
    if (!session.meta.changes) unauthorized()
    return { id, user_id: user, device_id: device }
  }

  // Rotation issues a child session and retires the presented token. Presenting a token again is reuse and
  // revokes the whole family, except within `refreshGrace` seconds when no child has been used yet (the
  // client most likely lost the response): then the unused children are superseded (revoked) and a new
  // child is issued. A superseded token presented later still counts as reuse. Users being deleted can
  // refresh, but `authorize` only admits them to DELETE /v1/me.
  async rotateSession(oldToken: string, newToken: string): Promise<Session> {
    const id = crypto.randomUUID()
    const previous = await hash(oldToken)
    const t = now()
    const blocking = `EXISTS(SELECT 1 FROM sessions c WHERE c.rotated_from=s.id
      AND (c.created_at<=? OR EXISTS(SELECT 1 FROM sessions g WHERE g.rotated_from=c.id)))`
    const usable = `s.refresh_hash=? AND s.expires_at>? AND s.revoked_at IS NULL AND NOT ${blocking}`
    const [, insert] = await this.db.batch<Session>([
      this.query(`UPDATE sessions SET revoked_at=? WHERE revoked_at IS NULL
        AND rotated_from IN (SELECT s.id FROM sessions s WHERE ${usable})`, t, previous, t, t - refreshGrace),
      this.query(`INSERT INTO sessions(id,user_id,device_id,refresh_hash,expires_at,family_id,rotated_from,created_at)
        SELECT ?,s.user_id,s.device_id,?,s.expires_at,s.family_id,s.id,? FROM sessions s JOIN users u ON u.id=s.user_id
        WHERE ${usable} RETURNING id,user_id,device_id`, id, await hash(newToken), t, previous, t, t - refreshGrace),
      this.query(`UPDATE sessions SET revoked_at=? WHERE family_id IN (SELECT family_id FROM sessions WHERE refresh_hash=?)
        AND NOT EXISTS(SELECT 1 FROM sessions WHERE id=?)`, t, previous, id),
    ])
    return insert.results[0] ?? unauthorized()
  }
  async authorize(identity: Identity, deleting = false) {
    const active = await this.query(`SELECT 1 FROM sessions s JOIN users u ON s.user_id=u.id
      WHERE s.id=? AND s.user_id=? AND s.device_id=? AND s.revoked_at IS NULL AND s.expires_at>?
      AND (u.deleting=0 OR ?=1)`, identity.sid, identity.sub, identity.device_id, now(), Number(deleting)).first()
    if (!active) unauthorized()
  }
  async activeUser(user: string) {
    return !!await this.query('SELECT 1 FROM users WHERE id=? AND deleting=0', user).first()
  }
  async alias(user: string) {
    return await this.query('SELECT token FROM inbound_aliases WHERE user_id=? AND revoked_at IS NULL', user)
      .first<string>('token') ?? unauthorized()
  }
  async rotateAlias(user: string) {
    const token = aliasToken()
    await this.db.batch([
      this.query('UPDATE inbound_aliases SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL', now(), user),
      this.query('INSERT INTO inbound_aliases(token,user_id) VALUES(?,?)', token, user),
    ])
    return token
  }
  async inboundUser(token: string) {
    return this.query(`SELECT a.user_id FROM inbound_aliases a JOIN users u ON u.id=a.user_id
      WHERE a.token=? AND a.revoked_at IS NULL AND u.deleting=0`, token).first<string>('user_id')
  }
  // Counts one event against a per-token hourly budget. The stored count saturates at cap + 1.
  private async countInbound(token: string, budget: 'attempt' | 'lookup' | 'preauth', cap: number) {
    const t = now()
    const key = await hash(`inbound:${budget}:${token}`)
    const [, result] = await this.db.batch<{ count: number }>([
      this.query('DELETE FROM rate_limits WHERE expires_at <= ?', t),
      this.query(`INSERT INTO rate_limits(key,count,expires_at) VALUES(?,1,?)
        ON CONFLICT(key) DO UPDATE SET count=min(count+1, ?) RETURNING count`, key, t + 3600, cap + 1),
    ])
    return result.results[0].count
  }
  /** Rejected mail: up to 1,000 an hour get their reason; beyond that a generic rejection. */
  async allowInbound(token: string) {
    return await this.countInbound(token, 'preauth', inboundRejections) <= inboundRejections
  }
  /**
   * Every delivery attempt to a token, before any parsing: resource protection, separate from the booking budget.
   * Past the limit the handler tempfails, so senders retry later. Nothing is bounced.
   */
  async inboundAttempt(token: string) {
    return await this.countInbound(token, 'attempt', inboundAttempts) <= inboundAttempts
  }
  /** One DKIM key lookup that missed the cache. Past the limit the message is tempfailed before any DNS query. */
  async inboundKeyLookup(token: string) {
    return await this.countInbound(token, 'lookup', inboundKeyLookups) <= inboundKeyLookups
  }
  /** Whether `email` is verified for `user`, whether `domain` is allowlisted, and the user's verified addresses. */
  async inboundTrust(user: string, email: string, domain: string) {
    const [addresses, allowlisted] = await this.db.batch<{ email?: string; sender?: number }>([
      this.query('SELECT email, email=? AS sender FROM user_emails WHERE user_id=? AND verified_at IS NOT NULL', email, user),
      this.query('SELECT 1 FROM allowed_senders WHERE user_id=? AND domain=?', user, domain),
    ])
    return {
      verified: addresses.results.some(row => row.sender),
      allowlisted: allowlisted.results.length > 0 && !isMailboxProvider(domain),
      addresses: addresses.results.map(row => row.email!.toLowerCase()),
    }
  }
  async allowedSenders(user: string) {
    const rows = await this.query('SELECT domain FROM allowed_senders WHERE user_id=? ORDER BY domain', user)
      .all<{ domain: string }>()
    return rows.results.map(row => row.domain)
  }
  async replaceAllowedSenders(user: string, domains: string[]) {
    const [, , stored] = await this.db.batch<{ domain: string }>([
      this.query(`DELETE FROM allowed_senders WHERE user_id=?
        AND EXISTS(SELECT 1 FROM users WHERE id=? AND deleting=0)`, user, user),
      this.query(`INSERT INTO allowed_senders(user_id,domain)
        SELECT u.id,d.value FROM users u CROSS JOIN json_each(?) d WHERE u.id=? AND u.deleting=0`,
      JSON.stringify(domains), user),
      this.query('SELECT domain FROM allowed_senders WHERE user_id=? ORDER BY domain', user),
    ])
    return stored.results.map(row => row.domain)
  }
  async pendingDeletions(limit: number) {
    const rows = await this.query(`SELECT id FROM users WHERE deleting=1
      ORDER BY deletion_attempted_at NULLS FIRST, id LIMIT ?`, limit).all<{ id: string }>()
    return rows.results.map(row => row.id)
  }
  async overdueDeletionCount() {
    return await this.query(`SELECT count(*) AS total FROM users WHERE deleting=1
      AND deletion_started_at < ?`, now() - 86_400).first<number>('total') ?? 0
  }
  async beginDeletion(user: string) {
    const t = now()
    await this.query(`UPDATE users SET deleting=1, deletion_started_at=coalesce(deletion_started_at, ?),
      deletion_attempted_at=? WHERE id=?`, t, t, user).run()
  }
  async exportScanCursor() {
    return await this.query('SELECT after_id FROM export_scan WHERE singleton=1').first<string>('after_id') ?? ''
  }
  async exportScanUsers(after: string, limit: number) {
    const rows = await this.query(`SELECT id FROM users WHERE deleting=0 AND id>?
      ORDER BY id LIMIT ?`, after, limit).all<{ id: string }>()
    return rows.results.map(row => row.id)
  }
  async advanceExportScan(after: string) {
    await this.query(`INSERT INTO export_scan(singleton,after_id) VALUES(1,?)
      ON CONFLICT(singleton) DO UPDATE SET after_id=excluded.after_id`, after).run()
  }
  async deleteUser(user: string) {
    await this.db.batch([
      this.query('DELETE FROM magic_links WHERE email IN (SELECT email FROM user_emails WHERE user_id=?)', user),
      this.query('DELETE FROM challenges WHERE user_id=?', user),
      this.query('DELETE FROM users WHERE id=?', user),
    ])
  }
}
