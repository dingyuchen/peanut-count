import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { utcDay } from '../src/beancount-export'
import { dailySnapshots } from '../src/ledger-backups'
import { base, fetcher, ledgerFor, login, post, type Login } from './client'

afterEach(() => { vi.restoreAllMocks() })

// Two balanced transactions whose USD running total needs more than Beancount's 28 significant digits, so
// `ledger.export` fails with `invariant`. The core accepted both one by one before M2; it now rejects the second.
const unexportable = ['1000000000000000000000000', '0.00000001'].map((number, i) => ({
  op_id: crypto.randomUUID(), body: { type: 'transaction', date: '2026-01-0' + (i + 2), narration: 'Precision ' + i,
    postings: [{ account: 'Expenses:Uncategorized', units: { number, currency: 'USD' } },
      { account: 'Assets:Cash', units: { number: '-' + number, currency: 'USD' } }] },
}))
const exportFor = (a: Login, etag?: string) => fetcher(base + '/v1/export.beancount', { headers: {
  Authorization: 'Bearer ' + a.access_token, ...(etag ? { 'If-None-Match': etag } : {}),
} })
const objectKeys = async (prefix: string) => (await env.BACKUPS.list({ prefix })).objects.map(o => o.key).sort()

it('keeps backing up the op-log and returns a C2 error when the ledger cannot be exported', async () => {
  const a = await login()
  const stub = ledgerFor(a.user_id)
  const prefix = 'users/' + a.user_id + '/'
  const day = utcDay()
  expect(await runDurableObjectAlarm(stub)).toBe(true)
  expect(await env.BACKUPS.head(prefix + 'exports/latest.beancount')).not.toBeNull()
  expect(await env.BACKUPS.head(prefix + 'exports/daily/' + day + '.beancount')).not.toBeNull()
  await env.BACKUPS.put(prefix + 'latest.beancount', 'legacy export')
  await env.BACKUPS.put(prefix + 'daily/' + day + '.beancount', 'legacy export')
  // Committed directly, as ops accepted before the core started rejecting them would have been.
  await runInDurableObject(stub, (_, ctx) => {
    for (const op of unexportable) ctx.storage.sql.exec('INSERT INTO ledger_ops(op_id,author,body,created_at) VALUES(?,?,?,?)',
      op.op_id, a.device_id, JSON.stringify(op.body), new Date().toISOString())
    return ctx.storage.setAlarm(Date.now() + 60_000)
  })
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  expect(await runDurableObjectAlarm(stub)).toBe(true)
  expect(errors).toHaveBeenCalledWith('Ledger backup skipped the Beancount export', 'invariant')

  const latest = (await env.BACKUPS.get(prefix + 'latest.ndjson.gz'))!
  const log = await new Response(latest.body.pipeThrough(new DecompressionStream('gzip'))).text()
  expect(log.trim().split('\n').map(line => JSON.parse(line).op_id).slice(-2)).toEqual(unexportable.map(op => op.op_id))
  expect(await objectKeys(prefix)).toEqual([prefix + 'daily/' + day + '.ndjson.gz',
    prefix + 'latest.ndjson.gz'])

  const response = await exportFor(a, '*')
  expect(response.status).toBe(422)
  expect(await response.json()).toEqual({ error: { code: 'invariant', message: expect.stringContaining('precision') } })
})

it('downloads an authenticated export and revalidates by ledger head', async () => {
  const a = await login()
  const initial = await exportFor(a)
  const tag = initial.headers.get('ETag')!
  expect(initial.status).toBe(200)
  expect(initial.headers.get('Content-Type')).toBe('text/plain; charset=utf-8')
  expect(initial.headers.get('Content-Disposition')).toBe(`attachment; filename="peanut-count-${utcDay()}.beancount"`)
  expect(initial.headers.get('Cache-Control')).toBe('private, no-cache')
  expect(await initial.text()).toContain('open Assets:Cash')
  expect(tag).toMatch(/-2"$/)
  for (const condition of [tag, `"other,tag", W/${tag}`, '*']) {
    const unchanged = await exportFor(a, condition)
    expect(unchanged.status).toBe(304)
    expect(unchanged.headers.get('ETag')).toBe(tag)
    expect(unchanged.headers.get('Vary')).toBe('Authorization')
    expect(await unchanged.text()).toBe('')
  }
  expect((await fetcher(base + '/v1/export.beancount', { headers: { 'If-None-Match': tag } })).status).toBe(401)
  expect((await exportFor(await login(), tag)).status).toBe(200)
  const pushed = await post('/v1/sync', { device_id: a.device_id, base_seq: 2, ops: [{
    op_id: crypto.randomUUID(), body: { type: 'open', date: '2026-01-01', account: 'Assets:New' },
  }] }, a.access_token)
  expect(await pushed.json()).toMatchObject({ head: 3, rejected: [] })
  const changed = await exportFor(a, tag)
  expect(changed.status).toBe(200)
  expect(changed.headers.get('ETag')).toMatch(/-3"$/)
  expect(await changed.text()).toContain('open Assets:New')
})

// `ledger.apply` rejects an op after which `ledger.export` would fail (M3 review finding 1, part 2).
it('rejects at push time an op that would make the ledger unexportable', async () => {
  const a = await login()
  const response = await post('/v1/sync', { device_id: a.device_id, base_seq: 2, ops: unexportable }, a.access_token)
  expect(await response.json()).toMatchObject({ head: 3, accepted: [{ op_id: unexportable[0].op_id, seq: 3 }],
    rejected: [{ op_id: unexportable[1].op_id, code: 'invariant' }] })
  expect((await exportFor(a)).status).toBe(200)
})

it('overwrites latest and keeps the last 30 UTC calendar days, including gaps', async () => {
  const a = await login()
  const stub = ledgerFor(a.user_id)
  const prefix = 'users/' + a.user_id + '/'
  const day = (offset: number) => utcDay(Date.now() - offset * 86_400_000)
  for (let offset = 2; offset <= dailySnapshots + 10; offset++) {
    await env.BACKUPS.put(`${prefix}daily/${day(offset)}.ndjson.gz`, 'old')
    await env.BACKUPS.put(`${prefix}exports/daily/${day(offset)}.beancount`, 'old')
  }
  await env.BACKUPS.put(`${prefix}daily/${day(dailySnapshots)}.beancount`, 'legacy export')
  for (let run = 0; run < 2; run++) {
    await post('/v1/sync', { device_id: a.device_id, base_seq: 0, ops: [
      { op_id: crypto.randomUUID(), body: { type: 'open', date: '2026-01-01', account: 'Assets:Run' + run } }] }, a.access_token)
    expect(await runDurableObjectAlarm(stub)).toBe(true)
  }
  const days = [...Array.from({ length: dailySnapshots - 2 }, (_, i) => day(dailySnapshots - 1 - i)), day(0)]
  expect(await objectKeys(prefix + 'daily/')).toEqual(days.map(date => `${prefix}daily/${date}.ndjson.gz`))
  expect(await objectKeys(prefix + 'exports/daily/')).toEqual(days.map(date => `${prefix}exports/daily/${date}.beancount`))
  const today = (await env.BACKUPS.get(`${prefix}exports/daily/${day(0)}.beancount`))!
  const text = await today.text()
  expect(text).toContain('Assets:Run1')
  expect(today.customMetadata).toEqual({ head: '4' })
  expect((await env.BACKUPS.get(prefix + 'latest.ndjson.gz'))!.customMetadata).toEqual({ head: '4' })
  expect(await (await env.BACKUPS.get(prefix + 'exports/latest.beancount'))!.text()).toBe(text)
})
