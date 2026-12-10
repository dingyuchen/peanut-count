import { decode } from './tokens'

export const rawEmailTtl = 14 * 86_400_000

export async function encryptRawEmail(secret: string, raw: ArrayBuffer, objectKey: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) throw new Error('Invalid raw email AES key')
  const key = await crypto.subtle.importKey('raw', decode(secret), { name: 'AES-GCM' }, false, ['encrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt({
    name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(objectKey),
  }, key, raw)
  const envelope = new Uint8Array(1 + iv.length + ciphertext.byteLength)
  envelope[0] = 1
  envelope.set(iv, 1)
  envelope.set(new Uint8Array(ciphertext), 1 + iv.length)
  return envelope
}
