import { decode } from './tokens'

export const rawEmailTtl = 14 * 86_400_000
const keyIdBytes = 16
const ivBytes = 12
const tagBytes = 16
const utf8 = new TextEncoder()

function rawKey(secret: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) throw new Error('Invalid raw email AES key')
  return decode(secret)
}

async function keyId(key: Uint8Array<ArrayBuffer>) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', key)).slice(0, keyIdBytes)
}

function associatedData(objectKey: string, header: Uint8Array<ArrayBuffer>) {
  const path = utf8.encode(objectKey)
  const data = new Uint8Array(header.length + path.length)
  data.set(header)
  data.set(path, header.length)
  return data
}

export async function encryptRawEmail(secret: string, raw: ArrayBuffer, objectKey: string) {
  const bytes = rawKey(secret)
  const header = new Uint8Array(1 + keyIdBytes)
  header[0] = 2
  header.set(await keyId(bytes), 1)
  const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(ivBytes))
  const ciphertext = await crypto.subtle.encrypt({
    name: 'AES-GCM', iv, additionalData: associatedData(objectKey, header),
  }, key, raw)
  const envelope = new Uint8Array(header.length + iv.length + ciphertext.byteLength)
  envelope.set(header)
  envelope.set(iv, header.length)
  envelope.set(new Uint8Array(ciphertext), header.length + iv.length)
  return envelope
}

export function rawEmailKeys(active: string | undefined, previous: string | undefined): string[] {
  const retired: unknown = previous ? JSON.parse(previous) : []
  if (!Array.isArray(retired) || retired.some(key => typeof key !== 'string'))
    throw new Error('Invalid previous raw email keys')
  return active ? [active, ...retired] : retired
}

export async function decryptRawEmail(envelope: ArrayBuffer, objectKey: string, secrets: string[]) {
  const data = new Uint8Array(envelope)
  const version = data[0]
  if (version !== 1 && version !== 2) throw new Error('Unknown raw email envelope version')
  const headerBytes = version === 2 ? 1 + keyIdBytes : 1
  const bodyOffset = headerBytes + ivBytes
  if (data.byteLength < bodyOffset + tagBytes) throw new Error('Truncated raw email envelope')

  const iv = data.slice(headerBytes, bodyOffset)
  const additionalData = version === 2 ? associatedData(objectKey, data.slice(0, headerBytes)) : utf8.encode(objectKey)
  for (const secret of secrets) {
    const bytes = rawKey(secret)
    const id = version === 2 ? await keyId(bytes) : null
    if (id?.some((byte, index) => byte !== data[index + 1])) continue
    const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['decrypt'])
    try {
      return await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, data.slice(bodyOffset))
    } catch (err) {
      // Legacy envelopes have no key ID, so try the next retained key.
      if (version === 2) throw err
    }
  }
  throw new Error('Raw email key unavailable or envelope failed authentication')
}
