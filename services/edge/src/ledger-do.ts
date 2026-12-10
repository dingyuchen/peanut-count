import { DurableObject } from 'cloudflare:workers'
import type { Bindings } from './env'
import type { Applied, Json, Op } from './core'
import { ledgerCore } from './core-wasm'
import { schemaV1 } from './ledger-schema'
import { object, uuid } from './http'
import { Registry } from './registry'

type Stored = { seq: number; op_id: string; body: string }
type Rejection = { op_id: string; code: 'schema' | 'invariant' | 'merged' | 'stale_target'; reason: string }
const backupDelay = 10 * 60_000

export class UserLedger extends DurableObject<Bindings> {
  private sql: SqlStorage

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    void ctx.blockConcurrencyWhile(async () => {
      ctx.storage.transactionSync(() => {
        // workerd currently rejects PRAGMA user_version with SQLITE_AUTH, so the version is also kept in the
        // synchronous KV store (same SQLite transaction). Taking the max keeps both paths in step.
        let pragma: number | null = null
        try {
          pragma = this.sql.exec<{ user_version: number }>('PRAGMA user_version').one().user_version
        } catch (error) {
          if (!(error instanceof Error) || !error.message.includes('SQLITE_AUTH')) throw error
        }
        const version = Math.max(pragma ?? 0, ctx.storage.kv.get<number>('user_version') ?? 0)
        if (version === 0) this.sql.exec(schemaV1)
        else if (version !== 1) throw new Error('Unsupported ledger schema version')
        ctx.storage.kv.put('user_version', 1)
        if (pragma !== null && pragma !== 1) this.sql.exec('PRAGMA user_version = 1')
      })
    })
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
        for (const account of ['Assets:Cash', 'Expenses:Uncategorized']) {
          this.append('system', { op_id: crypto.randomUUID(), body: { type: 'open', account, date: '1970-01-01' } })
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
    for (const change of result.status_changes)
      this.sql.exec('UPDATE directives SET status = ? WHERE id = ?', change.status, change.id)
  }

  private append(author: string, op: Op) {
    const previous = this.sql.exec<Stored>('SELECT seq, body FROM ledger_ops WHERE op_id = ?', op.op_id).toArray()[0]
    if (previous) return { op_id: op.op_id, seq: previous.seq, annotated_body: JSON.parse(previous.body) as Json }
    if (!uuid.test(op.op_id)) throw Object.assign(new Error('Invalid op_id'), { code: 'schema' })
    const result = ledgerCore().apply(this.history(), op)
    const { seq } = this.sql.exec<{ seq: number }>(
      'INSERT INTO ledger_ops(op_id, author, body, created_at) VALUES(?, ?, ?, ?) RETURNING seq',
      op.op_id, author, JSON.stringify(result.body), new Date().toISOString(),
    ).one()
    this.materialize(result)
    return { op_id: op.op_id, seq, annotated_body: result.body }
  }

  async push(deviceId: string, _baseSeq: number, ops: Op[]) {
    // The cursor is advisory. Always validate against committed history, including earlier ops in this batch.
    if (!this.ctx.storage.kv.get('owner')) throw new Error('Uninitialized ledger')
    if (ops.length) await this.scheduleBackup()
    const accepted = []
    const rejected: Rejection[] = []
    for (const op of ops) {
      try {
        accepted.push(this.ctx.storage.transactionSync(() => this.append(deviceId, op)))
      } catch (err) {
        if (!object(err) || !(err instanceof Error)) throw err
        const code = err.code
        if (code !== 'schema' && code !== 'invariant' && code !== 'merged' && code !== 'stale_target') throw err
        rejected.push({ op_id: op.op_id, code, reason: err.message })
      }
    }
    return { accepted, rejected, head: this.head() }
  }

  exportBeancount() { return ledgerCore().export(this.history()).beancount }

  private async scheduleBackup() {
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + backupDelay)
  }

  async alarm() {
    await this.ctx.blockConcurrencyWhile(async () => {
      const owner = this.ctx.storage.kv.get<string>('owner')
      if (!owner) return
      const log = this.sql.exec<Stored & { author: string; created_at: string }>('SELECT * FROM ledger_ops ORDER BY seq')
        .toArray().map(row => JSON.stringify({ ...row, body: JSON.parse(row.body) })).join('\n')
      const key = `users/${owner}/${this.head()}`
      const beancount = this.exportBeancount()
      const gzip = new Response(new Blob([log + '\n']).stream().pipeThrough(new CompressionStream('gzip')))
      await Promise.all([
        this.env.BACKUPS.put(key + '.ndjson.gz', await gzip.arrayBuffer(), { httpMetadata: { contentType: 'application/x-ndjson' } }),
        this.env.BACKUPS.put(key + '.beancount', beancount, { httpMetadata: { contentType: 'text/plain; charset=utf-8' } }),
      ])
    })
  }

  async destroy() {
    await this.ctx.blockConcurrencyWhile(async () => {
      const owner = this.ctx.storage.kv.get<string>('owner')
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
