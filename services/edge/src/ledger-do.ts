import { DurableObject } from 'cloudflare:workers'
import type { Bindings } from './env'
import type { AccountHint, Applied, CategoryRule, EmailLookups, EmailParse, GmailConfirmation, Json, Matched, MatchRequest,
  MerchantAlias, Op, ParsedEmailFields } from './core'
import { ledgerCore } from './core-wasm'
import { attachedOriginal, emailInput, maxEmailBytes, parseMime, signedInput, type EmailDelivery, type EmailInput } from './email'
import type { ReviewCorrection } from './inbox'
import { authPolicyVersion } from './email-policy'
import { schemaV1, schemaV2, schemaV3, schemaV4, schemaV5, schemaV6, schemaV7 } from './ledger-schema'
import { errorCode, uuid } from './http'
import { decryptRawEmail, encryptRawEmail, rawEmailKeys, rawEmailTtl } from './raw-email'
import { readRawMessage } from './raw-message'
import { Registry } from './registry'
import { encode } from './tokens'

type Stored = { seq: number; op_id: string; body: string }
// `internal` (the core failed on this op) is an edge extension to the PLAN §5 codes; see README.
const rejectable = ['schema', 'invariant', 'merged', 'stale_target', 'internal'] as const
type RejectionCode = typeof rejectable[number]
type Rejection = { op_id: string; code: RejectionCode; reason: string }
// `auto_merge` is the merge the matcher committed right after this op (OPS.md "Matcher"). It is an additive field:
// `annotated_body` stays the op as stored, so pull and push agree on it.
type Accepted = { op_id: string; seq: number; annotated_body: Json; auto_merge?: { op_id: string; seq: number; body: Json } }
type ActivityKind = 'auto_merge' | 'auto_categorize'
type ActivityRow = { id: string; kind: ActivityKind; seq: number; directive_id: string; summary: string
  undo: string | null; created_at: string }
type MergeCount = 'auto_merges' | 'auto_unmerges' | 'unmerges'
// Within one push, learned aliases are read once and again only after an op changed them.
type AliasCache = { list?: MerchantAlias[] }
type EmailEntry = { payee?: string | null; meta?: Record<string, string>
  postings?: { account: string; units: { number: string; currency: string } }[] }
const uncategorized = 'Expenses:Uncategorized'
export type ExportResult = { beancount: string } | { error: { code: string; message: string } }
const backupDelay = 10 * 60_000
export const dailySnapshots = 30
export const schemaVersion = 7
// Authenticated mail per inbound token and hour: the first 200 distinct messages are parsed, the next 800 are held
// for review with their raw copy, and any beyond the 1,000 ceiling are held without it. Mail is never bounced.
export const intakeParsed = 200
export const intakeCeiling = 1000
type IntakeWindow = { ends: number; count: number }

type EmailOutcome =
  | { status: 'parsed'; directive_id: string; parsed_fields?: ParsedEmailFields }
  | { status: 'gmail_confirmation'; gmail_confirmation: GmailConfirmation }
  | { status: 'needs_review'; snippet: string; review_reason: string; parsed_fields?: ParsedEmailFields }
type ReviewStatus = EmailOutcome['status'] | 'ignored' | 'resolved' | 'duplicate'
type InboxRow = {
  fingerprint: string; received_at: string; sender: string; subject: string | null
  status: ReviewStatus; snippet: string | null; review_reason: string | null
  gmail_code: string | null; gmail_link: string | null
}
type ReparseResult = { status: ReviewStatus } | { error: 'not_found' | 'raw_unreadable' }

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
    if (version < 4) storage.sql.exec(schemaV4)
    if (version < 5) storage.sql.exec(schemaV5)
    if (version < 6) storage.sql.exec(schemaV6)
    if (version < 7) storage.sql.exec(schemaV7)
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

  // Run inside transactionSync. `history` is the committed op list; accepted ops are appended to it last, after every
  // write that could throw, so a rolled-back op never reaches it. With `aliases`, a create goes through the matcher.
  private append(author: string, op: Op, history: Op[], aliases?: AliasCache): Accepted {
    const previous = this.sql.exec<Stored>('SELECT seq, body FROM ledger_ops WHERE op_id = ?', op.op_id).toArray()[0]
    if (previous) return { op_id: op.op_id, seq: previous.seq, annotated_body: JSON.parse(previous.body) as Json,
      ...this.autoMergeAfter(op.op_id) }
    if (!uuid.test(op.op_id)) throw Object.assign(new Error('Invalid op_id'), { code: 'schema' })
    this.refuseStaleUndo(op.body)
    const result = ledgerCore().apply(history, op, aliases && this.matchRequest('device', aliases))
    const { accepted, ops } = this.commitMatched(author, op.op_id, result)
    if (aliases && (result.alias_changes.length || result.merge?.alias_changes.length)) aliases.list = undefined
    history.push(...ops)
    return accepted
  }

  private autoMerge() {
    return this.ctx.storage.kv.get<boolean>('auto_merge') ?? true
  }

  private merchantAliases() {
    return this.sql.exec<MerchantAlias>('SELECT pattern,payee,account FROM merchant_aliases ORDER BY pattern').toArray()
  }

  private matchRequest(source: MatchRequest['source'], aliases: AliasCache = {}): MatchRequest {
    return { source, settings: { auto_merge: this.autoMerge() }, merchant_aliases: aliases.list ??= this.merchantAliases(),
      merge_op_id: serverOpId(Date.now()) }
  }

  // Persists an applied op and, when the matcher merged it, the automatic merge right after it (author `system`),
  // with its activity item. Returns the push acknowledgment and the ops to append to the in-memory history.
  private commitMatched(author: string, opId: string, result: Matched) {
    const accepted: Accepted = this.persistApplied(author, opId, result)
    const ops: Op[] = [{ op_id: opId, body: result.body }]
    const body = result.body as { op?: unknown; merge_op?: unknown }
    if (body.op === 'unmerge' && typeof body.merge_op === 'string') this.countUnmerge(body.merge_op)
    if (result.merge && result.match?.outcome === 'merge') {
      const { op_id, seq, annotated_body } = this.persistApplied('system', result.merge.op_id, result.merge)
      this.recordAutoMerge(op_id, seq, opId, result.match.keep, result.match.absorb)
      accepted.auto_merge = { op_id, seq, body: annotated_body }
      ops.push({ op_id, body: result.merge.body })
    }
    return { accepted, ops }
  }

  private autoMergeAfter(opId: string): Pick<Accepted, 'auto_merge'> {
    const merge = this.sql.exec<Stored>(`SELECT o.seq, o.op_id, o.body FROM activity a JOIN ledger_ops o ON o.op_id=a.id
      WHERE a.trigger_op=? AND a.kind='auto_merge'`, opId).toArray()[0]
    return merge ? { auto_merge: { op_id: merge.op_id, seq: merge.seq, body: JSON.parse(merge.body) as Json } } : {}
  }

  private directiveRow(id: string) {
    return this.sql.exec<{ date: string; payee: string | null; narration: string | null; meta: string | null }>(
      'SELECT date,payee,narration,meta FROM directives WHERE id=?', id).toArray()[0]
  }

  private recordAutoMerge(mergeId: string, seq: number, trigger: string, keep: string, absorb: string) {
    const kept = this.directiveRow(keep)
    const absorbed = this.directiveRow(absorb)
    const meta = JSON.parse(absorbed?.meta ?? '{}') as Record<string, string>
    const amount = this.sql.exec<{ units_num: string; units_ccy: string }>(
      'SELECT units_num,units_ccy FROM postings WHERE directive_id=? ORDER BY idx LIMIT 1', absorb).toArray()[0]
    const merchant = meta.bank_merchant || absorbed?.payee || 'A card alert'
    const summary = `${merchant}${amount ? ` ${amount.units_num.replace(/^-/, '')} ${amount.units_ccy}` : ''} merged into `
      + `${kept?.payee || kept?.narration || 'an entry'} (${kept?.date ?? 'unknown date'})`
    this.sql.exec(`INSERT INTO activity(id,kind,seq,trigger_op,directive_id,summary,undo,created_at)
      VALUES(?,'auto_merge',?,?,?,?,?,?)`, mergeId, seq, trigger, keep, summary,
    JSON.stringify({ op: 'unmerge', merge_op: mergeId }), new Date().toISOString())
    this.countMerge(meta, absorbed?.payee ?? null, 'auto_merges')
  }

  // An email entry the pipeline categorized (anything but Expenses:Uncategorized) is listed with the amend that
  // puts it back: the bank's merchant text as payee and Expenses:Uncategorized as counter-account.
  private recordCategorization(opId: string, seq: number, body: Json) {
    const entry = (body as { entry?: EmailEntry }).entry
    const [source, counter] = entry?.postings ?? []
    if (!entry || entry.postings?.length !== 2 || !counter || counter.account === uncategorized) return
    const merchant = entry.meta?.bank_merchant || entry.payee || 'A card alert'
    const undo = { op: 'amend', target: opId, entry: { ...entry, payee: entry.meta?.bank_merchant || entry.payee,
      postings: [source, { ...counter, account: uncategorized }] } }
    const summary = `${merchant} ${source.units.number.replace(/^-/, '')} ${source.units.currency} categorized as ${counter.account}`
    this.sql.exec(`INSERT INTO activity(id,kind,seq,trigger_op,directive_id,summary,undo,created_at)
      VALUES(?,'auto_categorize',?,NULL,?,?,?,?)`, opId, seq, opId, summary, JSON.stringify(undo), new Date().toISOString())
  }

  // Merge and unmerge counts per email template and bank merchant, to spot auto-merges users keep undoing (PLAN §12).
  private countMerge(meta: Record<string, string>, payee: string | null, column: MergeCount) {
    const template = meta.extractor_id ?? ''
    const merchant = (meta.bank_merchant || payee || '').trim().split(/\s+/).join(' ').toLowerCase()
    this.sql.exec(`INSERT INTO merge_stats(template,merchant,${column}) VALUES(?,?,1)
      ON CONFLICT(template,merchant) DO UPDATE SET ${column}=${column}+1`, template, merchant)
  }

  private countUnmerge(mergeOp: string) {
    const merge = this.sql.exec<{ body: string }>('SELECT body FROM ledger_ops WHERE op_id=?', mergeOp).toArray()[0]
    const { absorb } = merge ? JSON.parse(merge.body) as { absorb?: unknown } : {}
    const absorbed = typeof absorb === 'string' ? this.directiveRow(absorb) : undefined
    if (!absorbed) return
    const meta = JSON.parse(absorbed.meta ?? '{}') as Record<string, string>
    this.countMerge(meta, absorbed.payee, 'unmerges')
    if (this.sql.exec(`SELECT 1 FROM activity WHERE id=? AND kind='auto_merge'`, mergeOp).toArray().length)
      this.countMerge(meta, absorbed.payee, 'auto_unmerges')
  }

  // C4 activity feed, newest first. Undo is offered while it would restore the entry exactly: an auto-merge the core
  // still reports as undoable, or an auto-categorized draft that no later op has touched.
  activity(limit: number, before: number | null) {
    const rows = this.sql.exec<ActivityRow>(`SELECT id,kind,seq,directive_id,summary,undo,created_at FROM activity
      WHERE seq < ? ORDER BY seq DESC LIMIT ?`, before ?? Number.MAX_SAFE_INTEGER, limit + 1).toArray()
    const page = rows.slice(0, limit)
    const undoable = this.undoable(page)
    return {
      items: page.map(row => ({ id: row.id, kind: row.kind, summary: row.summary, created_at: row.created_at,
        ...(row.undo && undoable.has(row.id) ? { undo: JSON.parse(row.undo) as Json } : {}) })),
      next_cursor: rows.length > limit ? encode(new TextEncoder().encode(String(page[limit - 1].seq))) : null,
      unmerge_stats: this.sql.exec<Record<'template' | 'merchant', string> & Record<MergeCount, number>>(
        `SELECT template,merchant,auto_merges,auto_unmerges,unmerges FROM merge_stats
        ORDER BY auto_unmerges DESC,unmerges DESC,auto_merges DESC,template,merchant LIMIT 50`).toArray(),
    }
  }

  // An auto-categorization undo is a full-entry amend built when the email arrived. Once another op touched the
  // entry, replaying it would erase that change without a word, so it is refused like a stale unmerge. The same
  // rule makes each undo single-use: the accepted undo is itself a later op on the entry.
  private refuseStaleUndo(body: Json) {
    const amend = body as { op?: unknown; target?: unknown }
    if (amend.op !== 'amend' || typeof amend.target !== 'string') return
    const row = this.sql.exec<ActivityRow>(`SELECT id,kind,seq,directive_id,summary,undo,created_at FROM activity
      WHERE kind='auto_categorize' AND directive_id=?`, amend.target).toArray()[0]
    if (!row?.undo || sortedJson(JSON.parse(row.undo)) !== sortedJson(body)) return
    if (!this.undoable([row]).has(row.id)) throw Object.assign(
      new Error('The entry changed after it was categorized, and this undo would erase that change'),
      { code: 'stale_target' })
  }

  private undoable(rows: ActivityRow[]) {
    const ids = new Set<string>()
    if (rows.some(row => row.kind === 'auto_merge')) {
      for (const merge of ledgerCore().stateSummary(this.history()).merges) if (merge.undoable) ids.add(merge.merge_op)
    }
    const drafts = rows.filter(row => row.kind === 'auto_categorize')
    if (!drafts.length) return ids
    const touched = new Set<SqlStorageValue>()
    for (const row of this.sql.exec<Record<'target' | 'keep' | 'absorb' | 'reversed', SqlStorageValue>>(`SELECT
        json_extract(body,'$.target') AS target, json_extract(body,'$.keep') AS keep,
        json_extract(body,'$.absorb') AS absorb, json_extract(body,'$.entry.target') AS reversed
      FROM ledger_ops WHERE seq > ?`, Math.min(...drafts.map(row => row.seq))))
      for (const id of Object.values(row)) touched.add(id)
    for (const row of drafts) {
      const draft = this.sql.exec<{ flag: string | null; status: string }>('SELECT flag,status FROM directives WHERE id=?',
        row.directive_id).toArray()[0]
      if (draft?.flag === '!' && draft.status === 'active' && !touched.has(row.directive_id)) ids.add(row.id)
    }
    return ids
  }

  private persistApplied(author: string, opId: string, result: Applied): Accepted {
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
    const aliases: AliasCache = {}
    const accepted: Accepted[] = []
    const rejected: Rejection[] = []
    for (const op of ops) {
      try {
        accepted.push(this.ctx.storage.transactionSync(() => this.append(deviceId, op, history, aliases)))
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

  private accountHints() {
    return this.sql.exec<AccountHint>('SELECT bank,card_last4,account FROM account_hints ORDER BY bank,card_last4').toArray()
  }

  private categoryRules() {
    return this.sql.exec<CategoryRule>('SELECT id,coalesce(priority,0) AS priority,match,account FROM category_rules ORDER BY priority DESC,id')
      .toArray()
  }

  emailSettings() {
    return { auto_merge: this.autoMerge(),
      account_hints: this.accountHints(), category_rules: this.categoryRules() }
  }

  setAutoMerge(enabled: boolean) {
    if (!this.ctx.storage.kv.get('owner')) throw new Error('Uninitialized ledger')
    this.ctx.storage.kv.put('auto_merge', enabled)
  }

  replaceAccountHints(hints: AccountHint[]) {
    return this.ctx.storage.transactionSync(() => {
      if (!this.ctx.storage.kv.get('owner')) throw new Error('Uninitialized ledger')
      this.sql.exec('DELETE FROM account_hints')
      for (const hint of hints) this.sql.exec('INSERT INTO account_hints(bank,card_last4,account) VALUES(?,?,?)',
        hint.bank, hint.card_last4, hint.account)
      return this.accountHints()
    })
  }

  replaceCategoryRules(rules: CategoryRule[]) {
    return this.ctx.storage.transactionSync(() => {
      if (!this.ctx.storage.kv.get('owner')) throw new Error('Uninitialized ledger')
      this.sql.exec('DELETE FROM category_rules')
      for (const rule of rules) this.sql.exec('INSERT INTO category_rules(id,priority,match,account) VALUES(?,?,?,?)',
        rule.id, rule.priority, rule.match, rule.account)
      return this.categoryRules()
    })
  }

  private emailLookups(): EmailLookups {
    return {
      account_hints: this.accountHints(),
      category_rules: this.categoryRules(),
      merchant_aliases: this.merchantAliases(),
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
    const rows = this.sql.exec<InboxRow>(`SELECT fingerprint,received_at,sender,subject,status,snippet,
        gmail_code,gmail_link,review_reason FROM ingest_emails
        WHERE status IN ('needs_review','gmail_confirmation')
          AND (received_at, fingerprint) < (?,?)
        ORDER BY received_at DESC,fingerprint DESC LIMIT ?`,
    before?.received_at ?? '~', before?.fingerprint ?? '', limit + 1).toArray()
    const last = rows[limit - 1]
    const page = rows.slice(0, limit)
    return {
      emails: page.filter(row => row.status === 'needs_review').map(row => ({
        fingerprint: row.fingerprint, received_at: row.received_at, sender: row.sender, subject: row.subject,
        snippet: row.snippet ?? '', status: row.status, ...(row.review_reason ? { review_reason: row.review_reason } : {}),
      })),
      gmail_confirmations: page.filter(row => row.status === 'gmail_confirmation').map(row => ({
        fingerprint: row.fingerprint, received_at: row.received_at,
        ...(row.gmail_code ? { code: row.gmail_code } : {}), ...(row.gmail_link ? { link: row.gmail_link } : {}),
      })),
      next_cursor: rows.length > limit ? encode(new TextEncoder().encode(`${last.received_at}/${last.fingerprint}`)) : null,
    }
  }

  dismissEmail(fingerprint: string) {
    return this.ctx.storage.transactionSync(() => {
      const status = this.recordedEmailStatus(fingerprint)
      if (!status) return false
      if (isOpenEmail(status)) this.sql.exec(`UPDATE ingest_emails SET status='ignored', gmail_code=NULL, gmail_link=NULL
        WHERE fingerprint=?`, fingerprint)
      return true
    })
  }

  resolveEmail(fingerprint: string, opId: string, corrected: ReviewCorrection) {
    return this.ctx.storage.transactionSync(() => {
      const status = this.recordedEmailStatus(fingerprint)
      if (!status) return 'not_found' as const
      if (!this.sql.exec('SELECT 1 FROM ledger_ops WHERE op_id=?', opId).toArray().length) return 'stale_target' as const
      if (isOpenEmail(status)) this.sql.exec(`UPDATE ingest_emails SET status='resolved',directive_id=?,corrected_fields=?,
        gmail_code=NULL,gmail_link=NULL WHERE fingerprint=?`, opId, JSON.stringify(corrected), fingerprint)
      return 'resolved' as const
    })
  }

  private recordedEmailStatus(fingerprint: string) {
    return this.sql.exec<{ status: ReviewStatus }>('SELECT status FROM ingest_emails WHERE fingerprint=?', fingerprint)
      .toArray()[0]?.status
  }

  // Sender trust is decided once, at intake: only mail that passed the sender policy (DKIM aligned with an
  // allowlisted or verified From) is stored. The row records which policy version admitted it, whether it may book
  // (`auth_outcome`), whether its Message-ID was signed, and whether the verified-forward path chose the attached
  // message. Reparse honours that decision and re-runs parsing and mapping with current settings only. It does not
  // re-verify DKIM (keys may have rotated and x= may have passed since) or re-read the allowlist and verified
  // addresses, and it does not reapply the rate-limit hold: the user asked for this item to be parsed. A row admitted
  // under another policy version than the current one stays in review: what it was checked for is not known.
  reparseEmail(fingerprint: string): Promise<ReparseResult> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const row = this.sql.exec<{
        status: ReviewStatus; raw_r2_key: string | null; expires_at: string | null; attached_original: number
        auth_version: number | null; auth_outcome: string | null; auth_message_id: number; auth_date: number
      }>(`SELECT status,raw_r2_key,expires_at,attached_original,auth_version,auth_outcome,auth_message_id,auth_date
        FROM ingest_emails WHERE fingerprint=?`, fingerprint).toArray()[0]
      if (!row?.raw_r2_key || !row.expires_at || row.expires_at <= new Date().toISOString())
        return { error: 'not_found' }
      const raw = await this.env.BACKUPS.get(row.raw_r2_key)
      if (!raw) return { error: 'not_found' }
      if (!isOpenEmail(row.status)) return { status: row.status }
      const ciphertext = await raw.arrayBuffer()
      let email: EmailInput
      try {
        const keys = rawEmailKeys(this.env.RAW_EMAIL_KEY, this.env.RAW_EMAIL_PREVIOUS_KEYS)
        const plaintext = await decryptRawEmail(ciphertext, row.raw_r2_key, keys)
        if (plaintext.byteLength > maxEmailBytes) return { error: 'raw_unreadable' }
        // The same reading of the bytes as at intake.
        const message = readRawMessage(plaintext)
        if (message.ambiguity) return { error: 'raw_unreadable' }
        const mail = await parseMime(message.bytes)
        const original = row.attached_original ? await attachedOriginal(mail) : emailInput(mail)
        if (!original) return { error: 'raw_unreadable' }
        email = signedInput(original, { messageIdSigned: !!row.auth_message_id, dateSigned: !!row.auth_date })
      } catch {
        return { error: 'raw_unreadable' }
      }
      const review = row.auth_version !== authPolicyVersion ? 'legacy_intake'
        : row.auth_outcome !== 'bookable' ? row.auth_outcome ?? 'legacy_intake' : undefined
      const result = this.ctx.storage.transactionSync(() => this.reparseStored(fingerprint, email, review))
      if ('status' in result && result.status === 'parsed') await this.scheduleBackup()
      return result
    })
  }

  private reparseStored(fingerprint: string, email: EmailInput, review: string | undefined): ReparseResult {
    const status = this.recordedEmailStatus(fingerprint)
    if (!status) return { error: 'not_found' }
    if (!isOpenEmail(status)) return { status }

    let canonical: string | null = null
    let reason: string | undefined
    try {
      canonical = ledgerCore().fingerprint(email).fingerprint
    } catch (err) {
      reason = errorCode(err) ?? 'internal'
    }
    if (canonical && this.sql.exec(`SELECT 1 FROM ingest_emails
        WHERE (fingerprint=? OR canonical_fingerprint=?) AND fingerprint<>?`, canonical, canonical, fingerprint).toArray().length) {
      this.sql.exec(`UPDATE ingest_emails SET status='duplicate',gmail_code=NULL,gmail_link=NULL WHERE fingerprint=?`, fingerprint)
      return { status: 'duplicate' }
    }
    const outcome = reason ? emailReview(email, reason)
      : review ? this.reviewOnly(email, review) : this.applyEmail(email, Date.now())
    // Keep the inbox ID stable if the first fingerprint was a raw-hash fallback.
    this.sql.exec(`UPDATE ingest_emails SET status=?,directive_id=?,snippet=coalesce(?,snippet),gmail_code=?,gmail_link=?,
        review_reason=?,parsed_fields=coalesce(?,parsed_fields),canonical_fingerprint=coalesce(?,canonical_fingerprint)
      WHERE fingerprint=?`, ...emailOutcomeValues(outcome), canonical === fingerprint ? null : canonical, fingerprint)
    return { status: outcome.status }
  }

  ingestEmail({ email, raw, rawFingerprint, token, auth }: EmailDelivery) {
    // Serialize the optional R2 write with alarm and destroy so deletion cannot leave a new object behind.
    return this.ctx.blockConcurrencyWhile(async () => {
      const owner = this.ctx.storage.kv.get<string>('owner')
      if (!owner) throw new Error('Uninitialized ledger')
      const { RAW_EMAIL_KEY: key } = this.env
      const received = Date.now()
      const result = this.ctx.storage.transactionSync(() => {
        let fingerprint = rawFingerprint
        let fault: string | undefined
        try {
          fingerprint = ledgerCore().fingerprint(email).fingerprint
        } catch (err) {
          fault = errorCode(err) ?? 'internal'
        }
        const seen = this.sql.exec(`SELECT 1 FROM ingest_emails WHERE fingerprint=? OR canonical_fingerprint=? OR raw_fingerprint=?`,
          fingerprint, fingerprint, rawFingerprint).toArray()
        if (seen.length) return { status: 'duplicate' as const, fingerprint }
        // One debit per distinct message, in the same serialized transaction as deduplication: redeliveries are free.
        const budget = this.debitIntake(token, received)
        if (budget === 'ceiling') console.warn(JSON.stringify({ event: 'email_inbound_ceiling', user: owner }))
        const bookable = auth.outcome === 'bookable'
        // Over budget, mail is held without running the parser. Mail that may not book is parsed for the review
        // card only.
        const reason = fault ?? (budget === 'parse' ? undefined : bookable ? 'rate_limited' : auth.outcome)
        const outcome = reason ? emailReview(email, reason)
          : bookable ? this.applyEmail(email, received) : this.reviewOnly(email, auth.outcome)
        const { status } = outcome
        const expires = raw && key && budget !== 'ceiling' ? received + rawEmailTtl : null
        const path = expires === null ? null : `users/${owner}/emails/${fingerprint}.mime.enc`
        const expiresAt = expires === null ? null : new Date(expires).toISOString()
        this.sql.exec(`INSERT INTO ingest_emails(fingerprint,received_at,sender,subject,raw_r2_key,expires_at,
            raw_fingerprint,attached_original,auth_version,auth_outcome,auth_message_id,auth_date,
            status,directive_id,snippet,gmail_code,gmail_link,review_reason,parsed_fields)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        fingerprint, new Date(received).toISOString(), email.from, email.subject.slice(0, 512), path, expiresAt,
        rawFingerprint, Number(email.forwarded), auth.version, auth.outcome, Number(auth.messageIdSigned), Number(auth.dateSigned),
        ...emailOutcomeValues(outcome))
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

  // Counts one distinct message against the token's hourly budget. Called only inside ingestEmail's transaction.
  private debitIntake(token: string, received: number): 'parse' | 'review' | 'ceiling' {
    const kv = this.ctx.storage.kv
    const key = `intake:${token}`
    let window = kv.get<IntakeWindow>(key)
    if (!window || window.ends <= received) {
      // A new hour. Drop every expired window, those of rotated tokens included.
      for (const [name, stale] of kv.list<IntakeWindow>({ prefix: 'intake:' })) if (stale.ends <= received) kv.delete(name)
      window = { ends: received + 3_600_000, count: 0 }
    }
    window.count = Math.min(window.count + 1, intakeCeiling + 1)
    kv.put(key, window)
    return window.count <= intakeParsed ? 'parse' : window.count <= intakeCeiling ? 'review' : 'ceiling'
  }

  // Parses mail that may not book, for the review card. It never creates a ledger entry, and a Gmail confirmation
  // read from such mail is not offered.
  private reviewOnly(email: EmailInput, reason: string): EmailOutcome {
    let parsed: EmailParse
    try {
      parsed = ledgerCore().parseEmail(email, this.emailLookups())
    } catch {
      return emailReview(email, reason)
    }
    if (parsed.status === 'gmail_confirmation') return emailReview(email, reason)
    return { status: 'needs_review', snippet: parsed.snippet, review_reason: reason, parsed_fields: parsed.parsed_fields }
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
      return { status: 'gmail_confirmation', gmail_confirmation: parsed.gmail_confirmation }
    if (parsed.status === 'needs_review')
      return { status: 'needs_review', snippet: parsed.snippet, review_reason: parsed.review_reason ?? 'unmatched_template',
        parsed_fields: parsed.parsed_fields }

    const history = this.history()
    const op: Op = { op_id: serverOpId(received), body: parsed.op_body }
    let applied: Matched
    try {
      // The matcher runs against this same transaction's ledger state (PLAN §6.2 step 6).
      applied = ledgerCore().apply(history, op, this.matchRequest('email'))
    } catch (err) {
      return { status: 'needs_review', snippet: parsed.snippet, review_reason: errorCode(err) ?? 'internal',
        parsed_fields: parsed.parsed_fields }
    }
    // SQL errors escape transactionSync so the op, materialized rows and inbox row roll back together.
    const { accepted } = this.commitMatched('email', op.op_id, applied)
    if (applied.match?.outcome !== 'merge') this.recordCategorization(op.op_id, accepted.seq, applied.body)
    return { status: 'parsed', directive_id: op.op_id, parsed_fields: parsed.parsed_fields }
  }
}

function isOpenEmail(status: ReviewStatus) {
  return status === 'gmail_confirmation' || status === 'needs_review'
}

function emailOutcomeValues(outcome: EmailOutcome) {
  return [
    outcome.status,
    outcome.status === 'parsed' ? outcome.directive_id : null,
    outcome.status === 'needs_review' ? outcome.snippet : null,
    outcome.status === 'gmail_confirmation' ? outcome.gmail_confirmation.code : null,
    outcome.status === 'gmail_confirmation' ? outcome.gmail_confirmation.link : null,
    outcome.status === 'needs_review' ? outcome.review_reason : null,
    'parsed_fields' in outcome && outcome.parsed_fields ? JSON.stringify(outcome.parsed_fields) : null,
  ] as const
}

// A crude rendering of HTML-only mail for review cards on paths that skip the core's renderer (rate limit, core
// fault). It drops head, style and script blocks and every tag, and decodes common entities. Each step is linear.
export function htmlSnippetText(html: string) {
  const source = html.slice(0, 64 * 1024)
  const opening = /<(head|script|style)\b[^<>]*>/gi
  let text = ''
  let last = 0
  for (let match = opening.exec(source); match; match = opening.exec(source)) {
    text += source.slice(last, match.index) + ' '
    const closing = new RegExp(`</${match[1]}\\s*>`, 'gi')
    closing.lastIndex = opening.lastIndex
    if (!closing.exec(source)) {
      last = source.length
      break
    }
    last = opening.lastIndex = closing.lastIndex
  }
  text += source.slice(last)
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  return text.replace(/<[^<>]*>/g, ' ').replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]{2,6}));/gi, (entity, dec, hex, name) => {
    if (name) return named[name.toLowerCase()] ?? entity
    const code = dec ? Number(dec) : parseInt(hex, 16)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' '
  })
}

function emailReview(email: EmailInput, reason: string): EmailOutcome {
  const text = email.text?.trim() || (email.html && htmlSnippetText(email.html).trim()) || email.subject
  const snippet = Array.from(text.slice(0, 2048).replace(/\s+/gu, ' ').replace(/\p{Cc}/gu, '')).slice(0, 240).join('')
  return { status: 'needs_review', snippet, review_reason: reason }
}

// JSON with object keys sorted at every level, to compare op bodies whatever their key order.
function sortedJson(value: unknown) {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : item)
}

// A UUIDv7 for ops the server writes: email entries and automatic merges.
function serverOpId(timestamp: number) {
  const time = timestamp.toString(16).padStart(12, '0')
  return `${time.slice(0, 8)}-${time.slice(8)}-7${crypto.randomUUID().slice(15)}`
}
