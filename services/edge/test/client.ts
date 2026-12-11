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
export interface Login { access_token: string; refresh_token: string; user_id: string; device_id: string; email?: string }
export interface Link { token: string; verifier: string }
const sha256url = async (value: string) => btoa(String.fromCharCode(...new Uint8Array(
  await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
export const newVerifier = () => crypto.randomUUID() + crypto.randomUUID()
export async function requestLink(email: string, access?: string, verifier = newVerifier(), ip?: string): Promise<Link> {
  let delivered = ''
  const spy = vi.spyOn(mail, 'mailer').mockReturnValue({ async send(to, url) {
    expect(to).toBe(email)
    delivered = new URLSearchParams(new URL(url).hash.slice(1)).get('token')!
  } })
  try {
    const response = await post('/v1/auth/magic/request', { email, code_challenge: await sha256url(verifier) }, access, ip)
    expect(response.status).toBe(202)
    expect(delivered.length).toBeGreaterThan(32)
    return { token: delivered, verifier }
  } finally { spy.mockRestore() }
}
export const verifyLink = (link: Link, device_id = crypto.randomUUID(), access?: string) =>
  post('/v1/auth/magic/verify', { ...link, device_id }, access)
export async function login(email = crypto.randomUUID() + '@example.org', ip?: string) {
  const result = await verifyLink(await requestLink(email, undefined, undefined, ip))
  expect(result.status).toBe(200)
  return result.json<Login & { email: string }>()
}
export const ledgerFor = (user: string) => env.LEDGER.getByName(user)
