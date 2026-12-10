import { DurableObject } from 'cloudflare:workers'
import type { Bindings } from './env'
import type { Applied, Json, Op } from './core'
import { ledgerCore } from './core-wasm'
import { schemaV1 } from './ledger-schema'
import { errorCode, uuid } from './http'
import { Registry } from './registry'

type Stored = { seq: number; op_id: string; body: string }
// `internal` (the core failed on this op) is an edge extension to the PLAN §5 codes; see README.
const rejectable = ['schema', 'invariant', 'merged', 'stale_target', 'internal'] as const
type RejectionCode = typeof rejectable[number]
type Rejection = { op_id: string; code: RejectionCode; reason: string }
export type ExportResult = { beancount: string } | { error: { code: string; message: string } }
const backupDelay = 10 * 60_000
export const dailySnapshots = 30
export const schemaVersion = 1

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
    if (version === 0) storage.sql.exec(schemaV1)
    else if (version !== schemaVersion) throw new Error(`Unsupported ledger schema version ${version}`)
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
    const { seq } = this.sql.exec<{ seq: number }>(
      'INSERT INTO ledger_ops(op_id, author, body, created_at) VALUES(?, ?, ?, ?) RETURNING seq',
      op.op_id, author, JSON.stringify(result.body), new Date().toISOString(),
    ).one()
    this.materialize(result)
    history.push({ op_id: op.op_id, body: result.body })
    return { op_id: op.op_id, seq, annotated_body: result.body }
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

  private async scheduleBackup() {
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + backupDelay)
  }

  // Writes users/<id>/latest.* and users/<id>/daily/<UTC date>.*, then keeps only the newest
  // `dailySnapshots` days. The op-log is written first and independently: it is the authoritative backup,
  // and a ledger that cannot be exported must not stop it.
  async alarm() {
    await this.ctx.blockConcurrencyWhile(async () => {
      const owner = this.ctx.storage.kv.get<string>('owner')
      if (!owner) return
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

  ingestEmail(): never { throw new Error('TODO(M4): email ingestion') }
}
