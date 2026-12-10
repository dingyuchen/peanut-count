import { DurableObject } from 'cloudflare:workers'
import type { Bindings } from './env'
import type { AccountHint, Applied, CategoryRule, EmailLookups, EmailParse, GmailConfirmation, Json, Op, ParsedEmailFields } from './core'
import { ledgerCore } from './core-wasm'
import type { EmailDelivery, EmailInput } from './email'
import { schemaV1, schemaV2, schemaV3 } from './ledger-schema'
import { errorCode, uuid } from './http'
import { encryptRawEmail, rawEmailTtl } from './raw-email'
import { Registry } from './registry'

type Stored = { seq: number; op_id: string; body: string }
// `internal` (the core failed on this op) is an edge extension to the PLAN §5 codes; see README.
const rejectable = ['schema', 'invariant', 'merged', 'stale_target', 'internal'] as const
type RejectionCode = typeof rejectable[number]
type Rejection = { op_id: string; code: RejectionCode; reason: string }
export type ExportResult = { beancount: string } | { error: { code: string; message: string } }
const backupDelay = 10 * 60_000
export const dailySnapshots = 30
export const schemaVersion = 3

type EmailOutcome =
  | { status: 'parsed'; directive_id: string; parsed_fields?: ParsedEmailFields }
  | { status: 'ignored'; gmail_confirmation: GmailConfirmation }
  | { status: 'needs_review'; snippet: string; review_reason: string; parsed_fields?: ParsedEmailFields }

// workerd currently rejects PRAGMA user_version with SQLITE_AUTH, so the version is also kept in the
// synchronous KV store (same SQLite transaction). Taking the max keeps both paths in step.
export function migrate(storage: DurableObjectStorage) {
  return storage.transactionSync(() => {
    let pragma: number | null = null
    try {
      pragma = storage.sql.exec<{ user_version: number }>('PRAGMA user_version').one().user_version
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('SQLITE_AUTH')) throw error
    }
    const version = Math.max(pragma ?? 0, storage.kv.get<number>('user_version') ?? 0)
    if (version > schemaVersion) throw new Error(`Unsupported ledger schema version ${version}`)
    if (version === 0) storage.sql.exec(schemaV1)
    if (version < 2) storage.sql.exec(schemaV2)
    if (version < 3) storage.sql.exec(schemaV3)
    storage.kv.put('user_version', schemaVersion)
    if (pragma !== null && pragma !== schemaVersion) storage.sql.exec(`PRAGMA user_version = ${schemaVersion}`)
    return version
  })
}

async function gzip(text: string) {
  return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()
}

export class UserLedger extends DurableObject<Bindings> {
  private sql: SqlStorage

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    void ctx.blockConcurrencyWhile(async () => { migrate(ctx.storage) })
  }

  async init() {
    if (this.ctx.storage.kv.get('owner')) return
    await this.ctx.blockConcurrencyWhile(async () => {
      if (this.ctx.storage.kv.get('owner')) return
      const owner = this.ctx.id.name
      if (!owner || !await new Registry(this.env.REGISTRY).activeUser(owner))
        throw new Error('An active account is required')
      await this.scheduleBackup()
      this.ctx.storage.transactionSync(() => {
        const history = this.history()
        for (const account of ['Assets:Cash', 'Expenses:Uncategorized']) {
          this.append('system', { op_id: crypto.randomUUID(),
            body: { op: 'create', entry: { type: 'open', account, date: '1970-01-01' } } }, history)
        }
        this.ctx.storage.kv.put('owner', owner)
      })
    })
  }

  private head(): number {
    return this.sql.exec<{ head: number }>('SELECT coalesce(max(seq), 0) AS head FROM ledger_ops').one().head
  }

  private history(): Op[] {
    return this.sql.exec<Stored>('SELECT op_id, body FROM ledger_ops ORDER BY seq').toArray()
      .map(row => ({ op_id: row.op_id, body: JSON.parse(row.body) }))
  }

  pull(since: number, limit: number) {
    if (!Number.isSafeInteger(since) || since < 0 || !Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw new Error('Invalid pull range')
    const rows = this.sql.exec<Stored>(
      'SELECT seq, op_id, body FROM ledger_ops WHERE seq > ? ORDER BY seq LIMIT ?', since, limit + 1,
    ).toArray()
    const ops = rows.slice(0, limit).map(row => ({ ...row, body: JSON.parse(row.body) as Json }))
    return { ops, head: this.head(), more: rows.length > limit }
  }

  private materialize(result: Applied) {
    for (const d of result.directives) {
      this.sql.exec('INSERT OR REPLACE INTO directives(id,type,date,flag,payee,narration,meta,links,tags,status) VALUES(?,?,?,?,?,?,?,?,?,?)',
        d.id, d.type, d.date, d.flag, d.payee, d.narration, d.meta, d.links, d.tags, d.status)
      this.sql.exec('DELETE FROM postings WHERE directive_id = ?', d.id)
    }
    for (const p of result.postings) {
      this.sql.exec('INSERT OR REPLACE INTO postings(directive_id,idx,account,units_num,units_ccy,cost_num,cost_ccy,price_num,price_ccy) VALUES(?,?,?,?,?,?,?,?,?)',
        p.directive_id, p.idx, p.account, p.units_num, p.units_ccy, p.cost_num, p.cost_ccy, p.price_num, p.price_ccy)
    }
    // Rows keep their last content, postings included: aggregates must filter directives.status = 'active'.
    for (const change of result.status_changes)
      this.sql.exec('UPDATE directives SET status = ? WHERE id = ?', change.status, change.id)
    for (const { pattern, alias } of result.alias_changes) {
      if (alias) this.sql.exec('INSERT OR REPLACE INTO merchant_aliases(pattern,payee,account) VALUES(?,?,?)',
        pattern, alias.payee, alias.account)
      else this.sql.exec('DELETE FROM merchant_aliases WHERE pattern = ?', pattern)
    }
  }

  // Run inside transactionSync. `history` is the committed op list; the accepted op is appended to it last,
  // after every write that could throw, so a rolled-back op never reaches it.
  private append(author: string, op: Op, history: Op[]) {
    const previous = this.sql.exec<Stored>('SELECT seq, body FROM ledger_ops WHERE op_id = ?', op.op_id).toArray()[0]
    if (previous) return { op_id: op.op_id, seq: previous.seq, annotated_body: JSON.parse(previous.body) as Json }
    if (!uuid.test(op.op_id)) throw Object.assign(new Error('Invalid op_id'), { code: 'schema' })
    const result = ledgerCore().apply(history, op)
    const accepted = this.persistApplied(author, op.op_id, result)
    history.push({ op_id: op.op_id, body: result.body })
    return accepted
  }

  private persistApplied(author: string, opId: string, result: Applied) {
    const { seq } = this.sql.exec<{ seq: number }>(
      'INSERT INTO ledger_ops(op_id, author, body, created_at) VALUES(?, ?, ?, ?) RETURNING seq',
      opId, author, JSON.stringify(result.body), new Date().toISOString(),
    ).one()
    this.materialize(result)
    return { op_id: opId, seq, annotated_body: result.body }
  }

  async push(deviceId: string, _baseSeq: number, ops: Op[]) {
    // The cursor is advisory. Always validate against committed history, including earlier ops in this batch.
    if (!this.ctx.storage.kv.get('owner')) throw new Error('Uninitialized ledger')
    if (ops.length) await this.scheduleBackup()
    // No awaits below: the batch runs without interleaving, so one history read serves every op.
    const history = this.history()
    const accepted = []
    const rejected: Rejection[] = []
    for (const op of ops) {
      try {
        accepted.push(this.ctx.storage.transactionSync(() => this.append(deviceId, op, history)))
      } catch (err) {
        const code = errorCode(err) as RejectionCode | undefined
        if (!code || !rejectable.includes(code)) throw err
        if (code === 'internal') console.error('Ledger core failed on an op', err instanceof Error ? err.name : 'Unknown')
        rejected.push({ op_id: op.op_id, code,
          reason: code === 'internal' ? 'The ledger core failed on this op' : (err as Error).message })
      }
    }
    return { accepted, rejected, head: this.head() }
  }

  // Ledger rule failures are returned (they are a property of the data); core faults still throw.
  exportBeancount(): ExportResult {
    try {
      return { beancount: ledgerCore().export(this.history()).beancount }
    } catch (err) {
      const code = errorCode(err)
      if (!code || code === 'internal') throw err
      return { error: { code, message: (err as Error).message } }
    }
  }

  private async scheduleAlarm(deadline: number) {
    const alarm = await this.ctx.storage.getAlarm()
    if (alarm === null || alarm > deadline) await this.ctx.storage.setAlarm(deadline)
  }

  private scheduleBackup() {
    return this.scheduleAlarm(Date.now() + backupDelay)
  }

  // Writes users/<id>/latest.* and users/<id>/daily/<UTC date>.*, then keeps only the newest
  // `dailySnapshots` days. The op-log is written first and independently: it is the authoritative backup,
  // and a ledger that cannot be exported must not stop it.
  async alarm() {
    await this.ctx.blockConcurrencyWhile(async () => {
      const owner = this.ctx.storage.kv.get<string>('owner')
      if (!owner) return
      await this.pruneRawEmail()
      const head = String(this.head())
      const log = this.sql.exec<Stored & { author: string; created_at: string }>('SELECT * FROM ledger_ops ORDER BY seq')
        .toArray().map(row => JSON.stringify({ ...row, body: JSON.parse(row.body) })).join('\n')
      let exported: ExportResult
      try { exported = this.exportBeancount() } catch (err) {
        exported = { error: { code: errorCode(err) ?? 'internal', message: 'Export failed' } }
      }
      const prefix = `users/${owner}/`
      const day = new Date(Date.now()).toISOString().slice(0, 10)
      const archive = await gzip(log + '\n')
      const ndjson = { httpMetadata: { contentType: 'application/x-ndjson' }, customMetadata: { head } }
      await Promise.all([prefix + 'latest', `${prefix}daily/${day}`].map(key => this.env.BACKUPS.put(key + '.ndjson.gz', archive, ndjson)))
      if ('beancount' in exported) {
        const text = { httpMetadata: { contentType: 'text/plain; charset=utf-8' }, customMetadata: { head } }
        await Promise.all([prefix + 'latest', `${prefix}daily/${day}`].map(key => this.env.BACKUPS.put(key + '.beancount', exported.beancount, text)))
      } else {
        console.error('Ledger backup skipped the Beancount export', exported.error.code)
      }
      await this.pruneDaily(prefix + 'daily/', day)
    })
  }

  private async pruneRawEmail() {
    const cutoff = new Date().toISOString()
    const due = this.sql.exec<{ raw_r2_key: string }>(`SELECT raw_r2_key FROM ingest_emails
      WHERE expires_at <= ? AND raw_r2_key IS NOT NULL`, cutoff).toArray()
    for (let i = 0; i < due.length; i += 1000) {
      await this.env.BACKUPS.delete(due.slice(i, i + 1000).map(row => row.raw_r2_key))
    }
    this.sql.exec('UPDATE ingest_emails SET raw_r2_key=NULL, expires_at=NULL WHERE expires_at <= ?', cutoff)
    const next = this.sql.exec<{ expires_at: string }>(`SELECT expires_at FROM ingest_emails
      WHERE expires_at IS NOT NULL ORDER BY expires_at LIMIT 1`).toArray()[0]
    if (next) await this.scheduleAlarm(Date.parse(next.expires_at))
  }

  private async pruneDaily(prefix: string, today: string) {
    const oldest = new Date(Date.parse(today) - (dailySnapshots - 1) * 86_400_000).toISOString().slice(0, 10)
    const stale: string[] = []
    let cursor: string | undefined
    do {
      const page = await this.env.BACKUPS.list({ prefix, cursor })
      for (const { key } of page.objects) if (key.slice(prefix.length, prefix.length + 10) < oldest) stale.push(key)
      cursor = page.truncated ? page.cursor : undefined
    } while (cursor)
    for (let i = 0; i < stale.length; i += 1000) await this.env.BACKUPS.delete(stale.slice(i, i + 1000))
  }

  // Idempotent, so a failed deletion can be retried by the account owner or the scheduled sweeper.
  // The R2 prefix comes from the object name, not storage, so a retry after deleteAll still finds it.
  async destroy() {
    await this.ctx.blockConcurrencyWhile(async () => {
      const owner = this.ctx.id.name
      if (owner) {
        let cursor: string | undefined
        do {
          const page = await this.env.BACKUPS.list({ prefix: `users/${owner}/`, cursor })
          if (page.objects.length) await this.env.BACKUPS.delete(page.objects.map(item => item.key))
          cursor = page.truncated ? page.cursor : undefined
        } while (cursor)
      }
      await this.ctx.storage.deleteAlarm()
      await this.ctx.storage.deleteAll()
    })
  }

  emailSettings() {
    return {
      account_hints: this.sql.exec<AccountHint>('SELECT bank,card_last4,account FROM account_hints ORDER BY bank,card_last4').toArray(),
      category_rules: this.sql.exec<CategoryRule>('SELECT id,priority,match,account FROM category_rules ORDER BY priority DESC,id').toArray(),
    }
  }

  setAccountHint(bank: string, last4: string, account: string | null) {
    if (!this.ctx.storage.kv.get('owner')) throw new Error('Uninitialized ledger')
    if (account === null) this.sql.exec('DELETE FROM account_hints WHERE bank=? AND card_last4=?', bank, last4)
    else this.sql.exec('INSERT OR REPLACE INTO account_hints(bank,card_last4,account) VALUES(?,?,?)', bank, last4, account)
  }

  setCategoryRule(id: string, rule: Omit<CategoryRule, 'id'> | null) {
    if (!this.ctx.storage.kv.get('owner')) throw new Error('Uninitialized ledger')
    if (!rule) this.sql.exec('DELETE FROM category_rules WHERE id=?', id)
    else this.sql.exec('INSERT OR REPLACE INTO category_rules(id,priority,match,account) VALUES(?,?,?,?)',
      id, rule.priority, rule.match, rule.account)
  }

  private emailLookups(): EmailLookups {
    return {
      ...this.emailSettings(),
      merchant_aliases: this.sql.exec<EmailLookups['merchant_aliases'][number]>(
        'SELECT pattern,payee,account FROM merchant_aliases ORDER BY pattern',
      ).toArray(),
      payee_history: this.sql.exec<EmailLookups['payee_history'][number]>(`SELECT d.payee,
          source.account AS source_account, counter.account AS account
        FROM directives d
        JOIN postings source ON source.directive_id=d.id
        JOIN postings counter ON counter.directive_id=d.id AND source.idx<>counter.idx
        WHERE d.type='transaction' AND d.status='active' AND d.flag='*' AND d.payee IS NOT NULL
          AND EXISTS(SELECT 1 FROM account_hints h WHERE h.account=source.account)
          AND (SELECT count(*) FROM postings p WHERE p.directive_id=d.id)=2
        ORDER BY d.date DESC, d.id DESC, source.idx`).toArray(),
    }
  }

  inbox(limit: number, before: { received_at: string; fingerprint: string } | null) {
    const rows = this.sql.exec<{
      fingerprint: string; received_at: string; sender: string; subject: string | null
      snippet: string | null; gmail_code: string | null; gmail_link: string | null; review_reason: string | null
    }>(`SELECT fingerprint,received_at,sender,subject,snippet,gmail_code,gmail_link,review_reason FROM ingest_emails
        WHERE (status='needs_review' OR gmail_code IS NOT NULL)
          AND (received_at, fingerprint) < (?,?)
        ORDER BY received_at DESC,fingerprint DESC LIMIT ?`,
    before?.received_at ?? '~', before?.fingerprint ?? '', limit + 1).toArray()
    const last = rows[limit - 1]
    return {
      items: rows.slice(0, limit).map(({ gmail_code, gmail_link, ...row }) =>
        gmail_code && gmail_link
          ? { ...row, status: 'gmail_confirmation' as const, gmail_confirmation: { code: gmail_code, link: gmail_link } }
          : { ...row, status: 'needs_review' as const }),
      next_cursor: rows.length > limit ? `${last.received_at}/${last.fingerprint}` : null,
    }
  }

  ingestEmail({ email, raw, rawFingerprint, rateLimited }: EmailDelivery) {
    // Serialize the optional R2 write with alarm and destroy so deletion cannot leave a new object behind.
    return this.ctx.blockConcurrencyWhile(async () => {
      const owner = this.ctx.storage.kv.get<string>('owner')
      if (!owner) throw new Error('Uninitialized ledger')
      const { RAW_EMAIL_KEY: key } = this.env
      const received = Date.now()
      const result = this.ctx.storage.transactionSync(() => {
        let fingerprint = rawFingerprint
        let reason = rateLimited ? 'rate_limited' : undefined
        try {
          fingerprint = ledgerCore().fingerprint(email).fingerprint
        } catch (err) {
          reason = errorCode(err) ?? 'internal'
        }
        const seen = this.sql.exec(`SELECT 1 FROM ingest_emails WHERE fingerprint=? OR raw_fingerprint=?`,
          fingerprint, rawFingerprint).toArray()
        if (seen.length) return { status: 'duplicate' as const, fingerprint }
        const outcome = reason ? emailReview(email, reason) : this.applyEmail(email, received)
        const { status } = outcome
        const expires = raw && key ? received + rawEmailTtl : null
        const path = expires === null ? null : `users/${owner}/emails/${fingerprint}.mime.enc`
        const expiresAt = expires === null ? null : new Date(expires).toISOString()
        this.sql.exec(`INSERT INTO ingest_emails(fingerprint,received_at,sender,subject,status,directive_id,
            raw_r2_key,expires_at,snippet,gmail_code,gmail_link,review_reason,parsed_fields,raw_fingerprint,attached_original)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        fingerprint, new Date(received).toISOString(), email.from, email.subject.slice(0, 512), status,
        status === 'parsed' ? outcome.directive_id : null, path, expiresAt,
        status === 'needs_review' ? outcome.snippet : null,
        status === 'ignored' ? outcome.gmail_confirmation.code : null,
        status === 'ignored' ? outcome.gmail_confirmation.link : null,
        status === 'needs_review' ? outcome.review_reason : null,
        'parsed_fields' in outcome && outcome.parsed_fields ? JSON.stringify(outcome.parsed_fields) : null,
        rawFingerprint, Number(email.forwarded))
        return { status, fingerprint, path, expires, expiresAt }
      })
      if (result.status === 'parsed') await this.scheduleBackup()
      if (raw && key && result.path && result.expires !== null && result.expiresAt) {
        // Persist cleanup tracking before writing ciphertext. A failed or ambiguous put is safe to expire.
        await this.scheduleAlarm(result.expires)
        try {
          const bytes = await encryptRawEmail(key, raw, result.path)
          await this.env.BACKUPS.put(result.path, bytes, {
            httpMetadata: { contentType: 'application/octet-stream' },
            customMetadata: { expires_at: result.expiresAt },
          })
        } catch {
          console.error('Optional encrypted email archive write failed')
        }
      }
      return { status: result.status, fingerprint: result.fingerprint }
    })
  }

  private applyEmail(email: EmailInput, received: number): EmailOutcome {
    const lookups = this.emailLookups()
    let parsed: EmailParse
    try {
      parsed = ledgerCore().parseEmail(email, lookups)
    } catch (err) {
      return emailReview(email, errorCode(err) ?? 'internal')
    }
    if (parsed.status === 'gmail_confirmation')
      return { status: 'ignored', gmail_confirmation: parsed.gmail_confirmation }
    if (parsed.status === 'needs_review')
      return { status: 'needs_review', snippet: parsed.snippet, review_reason: parsed.review_reason ?? 'unmatched_template',
        parsed_fields: parsed.parsed_fields }

    const history = this.history()
    let op: Op
    let applied: Applied
    try {
      op = this.matchEmail({ op_id: emailOpId(received), body: parsed.op_body })
      applied = ledgerCore().apply(history, op)
    } catch (err) {
      return { status: 'needs_review', snippet: parsed.snippet, review_reason: errorCode(err) ?? 'internal',
        parsed_fields: parsed.parsed_fields }
    }
    // SQL errors escape transactionSync so the op, materialized rows and inbox row roll back together.
    this.persistApplied('email', op.op_id, applied)
    return { status: 'parsed', directive_id: op.op_id, parsed_fields: parsed.parsed_fields }
  }

  private matchEmail(op: Op) {
    // TODO(M5): run the candidate matcher here against the same transaction's ledger state.
    return op
  }
}

function emailReview(email: EmailInput, reason: string): EmailOutcome {
  const text = email.text?.trim() || email.subject
  const snippet = Array.from(text.slice(0, 2048).replace(/\s+/gu, ' ').replace(/\p{Cc}/gu, '')).slice(0, 240).join('')
  return { status: 'needs_review', snippet, review_reason: reason }
}

function emailOpId(timestamp: number) {
  const time = timestamp.toString(16).padStart(12, '0')
  return `${time.slice(0, 8)}-${time.slice(8)}-7${crypto.randomUUID().slice(15)}`
}
