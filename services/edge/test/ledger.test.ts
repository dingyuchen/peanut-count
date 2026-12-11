import { ledgerClient } from '../src/ledger-client'
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { expect, it, vi } from 'vitest'
import * as core from '../src/core-wasm'
import { wrapCore } from '../src/core-wasm'
import { maxPushBytes, maxPushOps } from '../src/http'
import { migrate, schemaVersion } from '../src/ledger-do'
import { base, fetcher, ledgerFor, login, post } from './client'

it('migrates an empty ledger, initializes once and serializes concurrent writes', async () => {
  const { user_id } = await login()
  const stub = ledgerFor(user_id)
  const ledger = ledgerClient(stub)
  expect(await runInDurableObject(stub, (_, ctx) => ctx.storage.kv.get('user_version'))).toBe(schemaVersion)
  const start = (await ledger.pull(0, 10)).head
  await stub.init()
  const op = { op_id: crypto.randomUUID(), body: { type: 'transaction', date: '2026-01-01', narration: 'Lunch',
    postings: [{ account: 'Expenses:Uncategorized', units: { number: '2', currency: 'SGD' } },
      { account: 'Assets:Cash', units: { number: '-2', currency: 'SGD' } }] } }
  const results = await Promise.all([ledger.push('a', start, [op]), ledger.push('b', start, [op]),
    ledger.push('b', start, [{ ...op, op_id: crypto.randomUUID() }])])
  expect(results[0].accepted[0].seq).toBe(results[1].accepted[0].seq)
  expect((await ledger.pull(start, 10)).head).toBe(start + 2)
  expect(await runInDurableObject(stub, (_, ctx) => ctx.storage.sql.exec('SELECT * FROM postings').toArray())).toHaveLength(4)
  expect(await runDurableObjectAlarm(stub)).toBe(true)
  const prefix = 'users/' + user_id + '/'
  const latest = (await env.BACKUPS.get(prefix + 'latest.ndjson.gz'))!
  expect(latest.customMetadata).toEqual({ head: String(start + 2) })
  const log = await new Response(latest.body.pipeThrough(new DecompressionStream('gzip'))).text()
  expect(log.trim().split('\n').map(line => JSON.parse(line).seq)).toEqual(Array.from({ length: start + 2 }, (_, i) => i + 1))
  expect({ beancount: await (await env.BACKUPS.get(prefix + 'exports/latest.beancount'))!.text() }).toEqual(await stub.exportBeancount())
})

it('re-runs the migration on an already migrated ledger and refuses an unknown schema version', async () => {
  const { user_id } = await login()
  await runInDurableObject(ledgerFor(user_id), (_, ctx) => {
    const ops = ctx.storage.sql.exec('SELECT count(*) AS n FROM ledger_ops').one().n
    expect(migrate(ctx.storage)).toBe(schemaVersion)
    expect(ctx.storage.sql.exec('SELECT count(*) AS n FROM ledger_ops').one().n).toBe(ops)
    ctx.storage.kv.put('user_version', schemaVersion + 1)
    expect(() => migrate(ctx.storage)).toThrow(/Unsupported ledger schema version/)
    ctx.storage.kv.put('user_version', schemaVersion)
  })
})

it('pages pulls at 500 ops by default', async () => {
  const a = await login()
  await runInDurableObject(ledgerFor(a.user_id), (_, ctx) => {
    for (let i = 0; i < 510; i++) ctx.storage.sql.exec('INSERT INTO ledger_ops(op_id,author,body,created_at) VALUES(?,?,?,?)',
      crypto.randomUUID(), 'system', '{}', new Date().toISOString())
  })
  const page = await (await fetcher(base + '/v1/sync', { headers: { Authorization: 'Bearer ' + a.access_token } }))
    .json<{ ops: unknown[]; more: boolean; head: number }>()
  expect(page.ops).toHaveLength(500)
  expect(page).toMatchObject({ more: true, head: 512 })
})

it('rejects only the op the core faults on and keeps processing the push', async () => {
  const a = await login()
  const real = core.ledgerCore()
  const bad = crypto.randomUUID()
  const spy = vi.spyOn(core, 'ledgerCore').mockReturnValue({ ...real, apply: (history, op) => {
    if (op.op_id === bad) throw Object.assign(new WebAssembly.RuntimeError('unreachable'), { code: 'internal' })
    return real.apply(history, op)
  } })
  try {
    const ops = [crypto.randomUUID(), bad, crypto.randomUUID()].map((op_id, i) =>
      ({ op_id, body: { type: 'open', date: '2026-01-01', account: 'Assets:Fault' + i } }))
    const response = await post('/v1/sync', { device_id: a.device_id, base_seq: 2, ops }, a.access_token)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ head: 4, min_client_version: env.MIN_CLIENT_VERSION,
      accepted: [expect.objectContaining({ op_id: ops[0].op_id, seq: 3 }), expect.objectContaining({ op_id: ops[2].op_id, seq: 4 })],
      rejected: [{ op_id: bad, code: 'internal', reason: 'The ledger core failed on this op' }] })
  } finally { spy.mockRestore() }
})

it('discards the core instance after a fault but not after a ledger rule failure', () => {
  const onFault = vi.fn()
  const failing = (err: unknown) => wrapCore({ call() { throw err } }, onFault)
  const rule = Object.assign(new Error('unbalanced'), { code: 'invariant' })
  expect(() => failing(rule).check([])).toThrow(rule)
  expect(onFault).not.toHaveBeenCalled()
  const trap = new WebAssembly.RuntimeError('unreachable')
  expect(() => failing(trap).check([])).toThrow(expect.objectContaining({ code: 'internal' }))
  expect(() => failing(Object.assign(new Error('panic'), { code: 'internal' })).export([])).toThrow(/panic/)
  expect(onFault).toHaveBeenCalledTimes(2)
})

it('bounds a push by op count and body size', async () => {
  const a = await login()
  const ops = Array.from({ length: maxPushOps + 1 }, () => ({ op_id: crypto.randomUUID(), body: {} }))
  const many = await post('/v1/sync', { device_id: a.device_id, base_seq: 0, ops }, a.access_token)
  expect(many.status).toBe(413)
  expect(await many.json()).toMatchObject({ error: { code: 'too_large' } })
  const huge = { device_id: a.device_id, base_seq: 0, ops: [{ op_id: crypto.randomUUID(), body: { narration: 'x'.repeat(maxPushBytes) } }] }
  expect((await post('/v1/sync', huge, a.access_token)).status).toBe(413)
  expect((await post('/v1/auth/refresh', { refresh_token: 'x'.repeat(70_000) })).status).toBe(413)
  expect((await post('/v1/sync', { device_id: a.device_id, base_seq: 0, ops: [] }, a.access_token)).status).toBe(200)
})

it('exports only handlers and classes from the Worker entry module', async () => {
  // workerd refuses to start a Worker whose entry module has any other named export.
  expect(Object.keys(await import('../src/index')).sort()).toEqual(['UserLedger', 'default'])
})
