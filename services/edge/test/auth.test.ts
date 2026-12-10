import { env } from 'cloudflare:workers'
import { createScheduledController, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { expect, it, vi } from 'vitest'
import { base, fetcher, ledgerFor, login, newVerifier, post, requestLink, verifyLink, type Login } from './client'
import worker from '../src/index'
import { UserLedger } from '../src/ledger-do'
import { refreshGrace } from '../src/registry'
import { hash, now } from '../src/tokens'
import * as mail from '../src/mailer'

const me = (token: string, method = 'GET') => fetcher(base + '/v1/me', { method, headers: { Authorization: 'Bearer ' + token } })
const refresh = (token: string) => post('/v1/auth/refresh', { refresh_token: token })

it('stores only the magic token hash, checks expiry and consumes links once', async () => {
  const email = crypto.randomUUID() + '@example.org'
  const link = await requestLink(email)
  const row = await env.REGISTRY.prepare('SELECT token_hash,expires_at FROM magic_links WHERE email=?').bind(email)
    .first<{ token_hash: string; expires_at: number }>()
  expect(row!.token_hash).toBe(await hash(link.token))
  expect(row!.expires_at - now()).toBeGreaterThan(895)
  expect(row!.expires_at - now()).toBeLessThanOrEqual(900)
  const verify = (l: typeof link) => verifyLink(l, 'phone')
  expect((await Promise.all([verify(link), verify(link)])).map(r => r.status).sort()).toEqual([200, 401])
  const expired = await requestLink(email)
  await env.REGISTRY.prepare('UPDATE magic_links SET expires_at=? WHERE token_hash=?').bind(now(), await hash(expired.token)).run()
  expect((await verify(expired)).status).toBe(401)
})

it('rotates refresh tokens and revokes the replayed family across generations', async () => {
  const email = crypto.randomUUID() + '@example.org'
  const a = await login(email)
  const other = await login(email)
  expect(a.user_id).toBe(other.user_id)
  const b = await (await refresh(a.refresh_token)).json<Login>()
  const c = await (await refresh(b.refresh_token)).json<Login>()
  expect(new Set([a.refresh_token, b.refresh_token, c.refresh_token]).size).toBe(3)
  expect((await me(c.access_token)).status).toBe(200)
  expect((await refresh(a.refresh_token)).status).toBe(401)
  expect((await refresh(c.refresh_token)).status).toBe(401)
  expect((await me(b.access_token)).status).toBe(401)
  expect((await me(other.access_token)).status).toBe(200)
})

it('enforces access expiry, signature and per-device authorship', async () => {
  const a = await login()
  expect((await me(a.access_token + 'xxx')).status).toBe(401)
  expect((await post('/v1/sync', { device_id: 'another', base_seq: 0, ops: [] }, a.access_token)).status).toBe(403)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 900_000)
  try { expect((await me(a.access_token)).status).toBe(401) } finally { clock.mockRestore() }
})

it('limits delivery by both normalized address and connecting IP', async () => {
  const deliver = vi.spyOn(mail, 'mailer').mockReturnValue({ async send() {} })
  try {
    const code_challenge = 'A'.repeat(43)
    const request = (email: string, ip: string) => post('/v1/auth/magic/request', { email, code_challenge }, undefined, ip)
    for (let i = 0; i < 5; i++) expect((await request('Same@Example.Org', '192.0.2.' + i)).status).toBe(202)
    expect((await request('same@example.org', '192.0.2.200')).status).toBe(429)
    for (let i = 0; i < 20; i++) expect((await request(i + '@example.org', '198.51.100.1')).status).toBe(202)
    expect((await request('one-more@example.org', '198.51.100.1')).status).toBe(429)
  } finally { deliver.mockRestore() }
})

it('isolates accounts, rotates inbound addresses, exports and deletes registry, ledger and backups', async () => {
  const a = await login()
  const b = await login()
  const initial = await (await me(a.access_token)).json<{ inbound_address: string }>()
  expect(initial.inbound_address).toMatch(/^tx\+[a-f0-9]{32}@ingest\.example\.com$/)
  const rotated = await (await post('/v1/me/inbound/rotate', {}, a.access_token)).json<{ inbound_address: string }>()
  expect(rotated.inbound_address).not.toBe(initial.inbound_address)
  expect(await (await me(a.access_token)).json()).toMatchObject(rotated)
  const push = await post('/v1/sync', { device_id: a.device_id, base_seq: 0, ops: [
    { op_id: crypto.randomUUID(), body: { type: 'open', date: '2026-01-01', account: 'Assets:Private' } }] }, a.access_token)
  expect(push.status).toBe(200)
  const exported = (token: string) => fetcher(base + '/v1/export.beancount', { headers: { Authorization: 'Bearer ' + token } }).then(r => r.text())
  expect(await exported(a.access_token)).toContain('Assets:Private')
  expect(await exported(b.access_token)).not.toContain('Assets:Private')
  await runDurableObjectAlarm(ledgerFor(a.user_id))
  const backups = () => env.BACKUPS.list({ prefix: 'users/' + a.user_id + '/' })
  expect((await backups()).objects.length).toBeGreaterThan(0)
  expect((await me(a.access_token, 'DELETE')).status).toBe(204)
  expect((await backups()).objects).toHaveLength(0)
  expect(await env.REGISTRY.prepare('SELECT id FROM users WHERE id=?').bind(a.user_id).first()).toBeNull()
  const ledgerRows = await runInDurableObject(ledgerFor(a.user_id), (_, ctx) => {
    const exists = ctx.storage.sql.exec("SELECT 1 FROM sqlite_schema WHERE name='ledger_ops'").toArray().length
    return exists ? ctx.storage.sql.exec('SELECT count(*) AS count FROM ledger_ops').one().count : 0
  })
  expect(ledgerRows).toBe(0)
  expect((await me(a.access_token)).status).toBe(401)
  expect((await refresh(a.refresh_token)).status).toBe(401)
  expect((await me(b.access_token)).status).toBe(200)
})

it('binds a magic link to the verifier of the client that requested it', async () => {
  const email = crypto.randomUUID() + '@example.org'
  expect((await post('/v1/auth/magic/request', { email })).status).toBe(400)
  expect((await post('/v1/auth/magic/request', { email, code_challenge: 'short' })).status).toBe(400)
  // An attacker forwards a link they requested; the victim's client holds a different verifier.
  const link = await requestLink(email)
  expect((await verifyLink({ token: link.token, verifier: newVerifier() })).status).toBe(401)
  expect((await post('/v1/auth/magic/verify', { token: link.token, device_id: 'phone' })).status).toBe(400)
  // A wrong verifier does not burn the link for its rightful client, which learns the account address.
  const ok = await verifyLink(link)
  expect(ok.status).toBe(200)
  expect(await ok.json()).toMatchObject({ email })
})

it('lets a client that lost a refresh response retry within the grace window', async () => {
  const a = await login()
  const lost = await (await refresh(a.refresh_token)).json<Login>()
  const retried = await refresh(a.refresh_token)
  expect(retried.status).toBe(200)
  const b = await retried.json<Login>()
  expect(b.refresh_token).not.toBe(lost.refresh_token)
  expect((await me(b.access_token)).status).toBe(200)
  expect((await me(lost.access_token)).status).toBe(401)
  const c = await (await refresh(b.refresh_token)).json<Login>()
  expect((await me(c.access_token)).status).toBe(200)
  // The superseded token surfacing later is still reuse.
  expect((await refresh(lost.refresh_token)).status).toBe(401)
  expect((await me(c.access_token)).status).toBe(401)
})

it('treats a refresh retry after the grace window as reuse', async () => {
  const a = await login()
  const b = await (await refresh(a.refresh_token)).json<Login>()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + (refreshGrace + 1) * 1000)
  try {
    expect((await refresh(a.refresh_token)).status).toBe(401)
    expect((await me(b.access_token)).status).toBe(401)
    expect((await refresh(b.refresh_token)).status).toBe(401)
  } finally { clock.mockRestore() }
})

it('finishes a failed account deletion after the access token expires', async () => {
  const a = await login()
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const destroy = vi.spyOn(UserLedger.prototype, 'destroy').mockImplementationOnce(() => { throw new Error('R2 unavailable') })
  try {
    expect((await me(a.access_token, 'DELETE')).status).toBe(500)
    expect(destroy).toHaveBeenCalledTimes(1)
  } finally { destroy.mockRestore(); errors.mockRestore() }
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000)
  try {
    expect((await me(a.access_token, 'DELETE')).status).toBe(401)
    // Sign-in stays closed, but refresh works and the new token is good for DELETE only.
    expect((await post('/v1/auth/magic/verify', { ...await requestLink(a.email!), device_id: 'phone' })).status).toBe(401)
    const renewed = await refresh(a.refresh_token)
    expect(renewed.status).toBe(200)
    const b = await renewed.json<Login>()
    expect((await me(b.access_token)).status).toBe(401)
    expect((await post('/v1/sync', { device_id: b.device_id, base_seq: 0, ops: [] }, b.access_token)).status).toBe(401)
    expect((await me(b.access_token, 'DELETE')).status).toBe(204)
  } finally { clock.mockRestore() }
  expect(await env.REGISTRY.prepare('SELECT 1 FROM users WHERE id=?').bind(a.user_id).first()).toBeNull()
})

it('sweeps accounts whose deletion failed part-way', async () => {
  const [a, keep] = [await login(), await login()]
  await post('/v1/sync', { device_id: a.device_id, base_seq: 2, ops: [
    { op_id: crypto.randomUUID(), body: { type: 'open', date: '2026-01-01', account: 'Assets:Gone' } }] }, a.access_token)
  await runDurableObjectAlarm(ledgerFor(a.user_id))
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const destroy = vi.spyOn(UserLedger.prototype, 'destroy').mockImplementationOnce(() => { throw new Error('R2 unavailable') })
  try { expect((await me(a.access_token, 'DELETE')).status).toBe(500) } finally { destroy.mockRestore(); errors.mockRestore() }
  expect((await env.BACKUPS.list({ prefix: 'users/' + a.user_id + '/' })).objects.length).toBeGreaterThan(0)

  await worker.scheduled(createScheduledController({ cron: '*/30 * * * *' }), env)
  expect(await env.REGISTRY.prepare('SELECT 1 FROM users WHERE id=?').bind(a.user_id).first()).toBeNull()
  expect((await env.BACKUPS.list({ prefix: 'users/' + a.user_id + '/' })).objects).toHaveLength(0)
  expect((await refresh(a.refresh_token)).status).toBe(401)
  expect((await me(keep.access_token)).status).toBe(200)
})
