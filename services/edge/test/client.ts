import { SELF } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { expect, vi } from 'vitest'
import * as mail from '../src/mailer'

export const base = 'https://ledger.example.com'
export const fetcher = (url: string, init?: RequestInit) => SELF.fetch(url, init)
export const post = (path: string, data: unknown, token?: string, ip?: string) => fetcher(base + path, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}),
    ...(ip ? { 'CF-Connecting-IP': ip } : {}) }, body: JSON.stringify(data),
})
export interface Login { access_token: string; refresh_token: string; user_id: string; device_id: string }
export async function requestLink(email: string, access?: string) {
  let delivered = ''
  const spy = vi.spyOn(mail, 'mailer').mockReturnValue({ async send(to, url) {
    expect(to).toBe(email)
    delivered = new URLSearchParams(new URL(url).hash.slice(1)).get('token')!
  } })
  try {
    expect((await post('/v1/auth/magic/request', { email }, access)).status).toBe(202)
    expect(delivered.length).toBeGreaterThan(32)
    return delivered
  } finally { spy.mockRestore() }
}
export async function login(email = crypto.randomUUID() + '@example.org') {
  const token = await requestLink(email)
  const result = await post('/v1/auth/magic/verify', { token, device_id: crypto.randomUUID() })
  expect(result.status).toBe(200)
  return result.json<Login>()
}
export const ledgerFor = (user: string) => env.LEDGER.getByName(user)
