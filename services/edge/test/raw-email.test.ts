import { expect, it } from 'vitest'
import { decryptRawEmail, encryptRawEmail, rawEmailKeys } from '../src/raw-email'
import { decode } from '../src/tokens'

const previous = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY'
const current = 'YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXowMTIzNDU'
const path = 'users/account/emails/fixture.mime.enc'
const raw = new TextEncoder().encode('Synthetic MIME data').buffer

it('selects the key by envelope ID after rotation and authenticates the path', async () => {
  const envelope = await encryptRawEmail(previous, raw, path)
  const keys = rawEmailKeys(current, JSON.stringify([previous]))
  expect(await decryptRawEmail(envelope.buffer, path, keys)).toEqual(raw)
  await expect(decryptRawEmail(envelope.buffer, path, [current])).rejects.toThrow()
  await expect(decryptRawEmail(envelope.buffer, path + 'other', keys)).rejects.toThrow()
  const changed = envelope.slice()
  changed[changed.length - 1] ^= 1
  await expect(decryptRawEmail(changed.buffer, path, keys)).rejects.toThrow()
})

it('decrypts v1 envelopes with a retained key', async () => {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await crypto.subtle.importKey('raw', decode(previous), 'AES-GCM', false, ['encrypt'])
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv,
    additionalData: new TextEncoder().encode(path) }, key, raw)
  const envelope = new Uint8Array(1 + iv.length + ciphertext.byteLength)
  envelope.set([1])
  envelope.set(iv, 1)
  envelope.set(new Uint8Array(ciphertext), 1 + iv.length)
  expect(await decryptRawEmail(envelope.buffer, path, [current, previous])).toEqual(raw)
})
