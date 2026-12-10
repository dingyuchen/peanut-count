import { object, unauthorized } from './http'

export const now = () => Math.floor(Date.now() / 1000)
export const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
export const decode = (str: string) => Uint8Array.from(atob(str.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
export const randomToken = (size = 32) => encode(crypto.getRandomValues(new Uint8Array(size)))
const utf8 = new TextEncoder()
export async function hash(value: string) {
  return encode(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(value))))
}
const header = encode(utf8.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })))
function signingKey(secret: string) {
  if (!secret || utf8.encode(secret).length < 32) throw new Error('Configure JWT_SECRET with at least 32 random bytes')
  return crypto.subtle.importKey('raw', utf8.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}
export interface Identity { sub: string; device_id: string; sid: string }
export async function sign(secret: string, claims: Identity) {
  const issued = now()
  const data = header + '.' + encode(utf8.encode(JSON.stringify({ ...claims, iat: issued, exp: issued + 900 })))
  return data + '.' + encode(new Uint8Array(await crypto.subtle.sign('HMAC', await signingKey(secret), utf8.encode(data))))
}
export async function verify(secret: string, token: string): Promise<Identity> {
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== header) unauthorized()
  const key = await signingKey(secret)
  try {
    if (!await crypto.subtle.verify('HMAC', key, decode(parts[2]), utf8.encode(parts[0] + '.' + parts[1]))) unauthorized()
    const value: unknown = JSON.parse(new TextDecoder().decode(decode(parts[1])))
    if (!object(value) || typeof value.exp !== 'number' || value.exp <= now() ||
      typeof value.sub !== 'string' || typeof value.device_id !== 'string' || typeof value.sid !== 'string') unauthorized()
    return { sub: value.sub, device_id: value.device_id, sid: value.sid }
  } catch { unauthorized() }
}
