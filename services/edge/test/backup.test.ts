import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { dailySnapshots } from '../src/ledger-do'
import { base, fetcher, ledgerFor, login, post, type Login } from './client'

afterEach(() => { vi.restoreAllMocks() })

// Two balanced transactions the v1 core accepts one by one, but whose USD running total needs more than
// Beancount's 28 significant digits, so `ledger.export` fails with `invariant`.
const unexportable = ['1000000000000000000000000', '0.00000001'].map((number, i) => ({
  op_id: crypto.randomUUID(), body: { type: 'transaction', date: '2026-01-0' + (i + 2), narration: 'Precision ' + i,
    postings: [{ account: 'Expenses:Uncategorized', units: { number, currency: 'USD' } },
      { account: 'Assets:Cash', units: { number: '-' + number, currency: 'USD' } }] },
}))
const exportFor = (a: Login) => fetcher(base + '/v1/export.beancount', { headers: { Authorization: 'Bearer ' + a.access_token } })
const objectKeys = async (prefix: string) => (await env.BACKUPS.list({ prefix })).objects.map(o => o.key).sort()

it('keeps backing up the op-log and returns a C2 error when the ledger cannot be exported', async () => {
  const a = await login()
  const stub = ledgerFor(a.user_id)
  // Committed directly, as ops accepted before the core started rejecting them would have been.
  await runInDurableObject(stub, (_, ctx) => {
    for (const op of unexportable) ctx.storage.sql.exec('INSERT INTO ledger_ops(op_id,author,body,created_at) VALUES(?,?,?,?)',
      op.op_id, a.device_id, JSON.stringify(op.body), new Date().toISOString())
    return ctx.storage.setAlarm(Date.now() + 60_000)
  })
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  expect(await runDurableObjectAlarm(stub)).toBe(true)
  expect(errors).toHaveBeenCalledWith('Ledger backup skipped the Beancount export', 'invariant')

  const prefix = 'users/' + a.user_id + '/'
  const latest = (await env.BACKUPS.get(prefix + 'latest.ndjson.gz'))!
  const log = await new Response(latest.body.pipeThrough(new DecompressionStream('gzip'))).text()
  expect(log.trim().split('\n').map(line => JSON.parse(line).op_id).slice(-2)).toEqual(unexportable.map(op => op.op_id))
  expect(await objectKeys(prefix)).toEqual([prefix + 'daily/' + new Date().toISOString().slice(0, 10) + '.ndjson.gz',
    prefix + 'latest.ndjson.gz'])

  const response = await exportFor(a)
  expect(response.status).toBe(422)
  expect(await response.json()).toEqual({ error: { code: 'invariant', message: expect.stringContaining('precision') } })
})

// TODO(M2): peanut-core's `ledger.apply` must reject an op after which `ledger.export` would fail (REVIEW
// finding 1, part 2; owned by M2). Unskip once the core on email-ledger does: today the v1 core accepts both.
it.skip('rejects at push time an op that would make the ledger unexportable', async () => {
  const a = await login()
  const response = await post('/v1/sync', { device_id: a.device_id, base_seq: 2, ops: unexportable }, a.access_token)
  expect(await response.json()).toMatchObject({ head: 3, accepted: [{ op_id: unexportable[0].op_id, seq: 3 }],
    rejected: [{ op_id: unexportable[1].op_id, code: 'invariant' }] })
  expect((await exportFor(a)).status).toBe(200)
})

it('overwrites the latest snapshot and keeps a bounded number of daily ones', async () => {
  const a = await login()
  const stub = ledgerFor(a.user_id)
  const prefix = 'users/' + a.user_id + '/'
  const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10)
  for (let offset = 1; offset <= dailySnapshots + 10; offset++) {
    await env.BACKUPS.put(`${prefix}daily/${day(offset)}.ndjson.gz`, 'old')
    await env.BACKUPS.put(`${prefix}daily/${day(offset)}.beancount`, 'old')
  }
  for (let run = 0; run < 2; run++) {
    await post('/v1/sync', { device_id: a.device_id, base_seq: 0, ops: [
      { op_id: crypto.randomUUID(), body: { type: 'open', date: '2026-01-01', account: 'Assets:Run' + run } }] }, a.access_token)
    expect(await runDurableObjectAlarm(stub)).toBe(true)
  }
  const keys = await objectKeys(prefix + 'daily/')
  const days = [...new Set(keys.map(key => key.slice((prefix + 'daily/').length, (prefix + 'daily/').length + 10)))]
  expect(days).toEqual(Array.from({ length: dailySnapshots }, (_, i) => day(dailySnapshots - 1 - i)))
  expect(keys).toHaveLength(dailySnapshots * 2)
  const today = await (await env.BACKUPS.get(`${prefix}daily/${day(0)}.beancount`))!.text()
  expect(today).toContain('Assets:Run1')
  expect((await env.BACKUPS.get(prefix + 'latest.ndjson.gz'))!.customMetadata).toEqual({ head: '4' })
  expect(await (await env.BACKUPS.get(prefix + 'latest.beancount'))!.text()).toBe(today)
})
