// Test-only DKIM signer (RFC 6376 §5) and key servers. Canonicalization is written separately from
// src/dkim.ts on purpose, so one shared mistake cannot make both sides agree.
import { vi } from 'vitest'
import type { KeyResolver, TxtLookup } from '../src/dkim'

export interface TestKey { algorithm: 'rsa-sha256' | 'ed25519-sha256'; privateKey: CryptoKey; record: string }

export const b64 = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
const utf8 = (text: string) => new TextEncoder().encode(text)
const sha256 = async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))

export async function rsaKey(modulusLength = 2048): Promise<TestKey> {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair
  const spki = await crypto.subtle.exportKey('spki', pair.publicKey) as ArrayBuffer
  return { algorithm: 'rsa-sha256', privateKey: pair.privateKey, record: `v=DKIM1; k=rsa; p=${b64(spki)}` }
}

export async function ed25519Key(): Promise<TestKey> {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair
  const raw = await crypto.subtle.exportKey('raw', pair.publicKey) as ArrayBuffer
  return { algorithm: 'ed25519-sha256', privateKey: pair.privateKey, record: `v=DKIM1; k=ed25519; p=${b64(raw)}` }
}

type Canon = 'simple' | 'relaxed'
export interface SignOptions {
  domain: string
  selector: string
  key: TestKey
  canonicalization?: `${Canon}/${Canon}`
  /** h= names. The default over-signs From and Subject. */
  headers?: string[]
  identity?: string
  timestamp?: number
  expiration?: number
  /** l= value; the body hash then covers only that many octets of the canonical body. */
  bodyLength?: number
}

const defaultHeaders = ['from', 'to', 'subject', 'date', 'message-id', 'mime-version', 'content-type', 'content-transfer-encoding',
  'from', 'subject']

function relaxedHeader(field: string) {
  const colon = field.indexOf(':')
  return field.slice(0, colon).trim().toLowerCase() + ':' +
    field.slice(colon + 1).replace(/\r\n/g, '').replace(/[ \t]+/g, ' ').trim() + '\r\n'
}

function canonicalBody(body: string, canon: Canon) {
  let lines = body.split('\r\n')
  if (canon === 'relaxed') lines = lines.map(line => line.replace(/[ \t]+/g, ' ').replace(/ $/, ''))
  while (lines.length && lines.at(-1) === '') lines.pop()
  return canon === 'relaxed' && !lines.length ? '' : lines.join('\r\n') + '\r\n'
}

/** Returns `message` (with CRLF line endings) under a new DKIM-Signature field. */
export async function signMessage(message: string, options: SignOptions) {
  const text = message.replace(/\r?\n/g, '\r\n')
  const split = text.indexOf('\r\n\r\n')
  const fields = text.slice(0, split).split(/\r\n(?=[^ \t])/)
  const [headerCanon, bodyCanon] = (options.canonicalization ?? 'relaxed/relaxed').split('/') as [Canon, Canon]
  const body = canonicalBody(text.slice(split + 4), bodyCanon)
  const names = options.headers ?? defaultHeaders
  const tags = [
    'v=1', `a=${options.key.algorithm}`, `c=${headerCanon}/${bodyCanon}`, `d=${options.domain}`, `s=${options.selector}`,
    options.identity !== undefined && `i=${options.identity}`,
    options.timestamp !== undefined && `t=${options.timestamp}`,
    options.expiration !== undefined && `x=${options.expiration}`,
    options.bodyLength !== undefined && `l=${options.bodyLength}`,
    `h=${names.join(':')}`,
  ].filter(Boolean)
  const bh = b64(await sha256(utf8(options.bodyLength === undefined ? body : body.slice(0, options.bodyLength))))
  const field = `DKIM-Signature: ${tags.join('; ')};\r\n\tbh=${bh};\r\n\tb=`

  const remaining = new Map<string, number>()
  let data = ''
  for (const name of names) {
    const matches = fields.filter(candidate => candidate.slice(0, candidate.indexOf(':')).trim().toLowerCase() === name)
    const left = remaining.get(name) ?? matches.length
    if (!left) continue
    remaining.set(name, left - 1)
    data += headerCanon === 'relaxed' ? relaxedHeader(matches[left - 1]) : matches[left - 1] + '\r\n'
  }
  data += headerCanon === 'relaxed' ? relaxedHeader(field).slice(0, -2) : field
  const signature = options.key.algorithm === 'rsa-sha256'
    ? await crypto.subtle.sign('RSASSA-PKCS1-v1_5', options.key.privateKey, utf8(data))
    : await crypto.subtle.sign('Ed25519', options.key.privateKey, await sha256(utf8(data)))
  const value = b64(signature)
  return `${field}${value.slice(0, 40)}\r\n\t${value.slice(40)}\r\n${text}`
}

/** An in-memory resolver: a string is the one TXT record at that name; absent names are NXDOMAIN. */
export function fakeResolver(table: Record<string, string | TxtLookup>): KeyResolver & { names: string[] } {
  const names: string[] = []
  return {
    names,
    async txt(name) {
      names.push(name)
      const entry = table[name]
      if (entry === undefined) return { status: 'missing', ttl: 60 }
      return typeof entry === 'string' ? { status: 'found', records: [entry], ttl: 300 } : entry
    },
  }
}

/** TXT presentation data as the DoH JSON API returns it: quoted 255-octet character-strings. */
export function txtPresentation(record: string) {
  const chunks = record.match(/[^]{1,255}/g) ?? ['']
  return chunks.map(chunk => `"${chunk.replace(/[\\"]/g, '\\$&')}"`).join(' ')
}

export const dohEndpoint = 'https://cloudflare-dns.com/dns-query'

/** A DNS table entry: one TXT record (TTL 300), an alias, a TXT record with its own TTL, or SERVFAIL. */
export type DohEntry = string | 'servfail' | { cname: string; ttl: number } | { txt: string; ttl: number }

/**
 * The DoH JSON answer a recursive resolver gives for TXT at `name`: it follows aliases, and absent names are
 * NXDOMAIN with an SOA whose minimum is 120 seconds.
 */
export function dohAnswer(table: Record<string, DohEntry>, name: string) {
  const question = [{ name: `${name}.`, type: 16 }]
  const answers: { name: string; type: number; TTL: number; data: string }[] = []
  let owner = name
  let entry = table[owner]
  while (typeof entry === 'object' && 'cname' in entry && answers.length < 16) {
    answers.push({ name: `${owner}.`, type: 5, TTL: entry.ttl, data: `${entry.cname}.` })
    owner = entry.cname
    entry = table[owner]
  }
  const soa = { name: `${owner.split('.').slice(-2).join('.')}.`, type: 6, TTL: 3600,
    data: 'ns.example. hostmaster.example. 2026120901 7200 3600 1209600 120' }
  const json = entry === 'servfail' ? { Status: 2, TC: false, Question: question }
    : entry === undefined ? { Status: 3, TC: false, Question: question, Answer: answers, Authority: [soa] }
    : { Status: 0, TC: false, Question: question, Answer: [...answers, typeof entry === 'string'
      ? { name: `${owner}.`, type: 16, TTL: 300, data: txtPresentation(entry) }
      : { name: `${owner}.`, type: 16, TTL: entry.ttl, data: txtPresentation((entry as { txt: string }).txt) }] }
  return Response.json(json, { headers: { 'content-type': 'application/dns-json' } })
}

/** Serves DoH answers from `table` through the global fetch, passing every other request through. */
export function serveKeysOverDoh(table: Record<string, DohEntry>) {
  const original = globalThis.fetch
  return vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.origin + url.pathname !== dohEndpoint) return original(input, init)
    return Promise.resolve(dohAnswer(table, url.searchParams.get('name')!))
  })
}
