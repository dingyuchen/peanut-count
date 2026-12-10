// DKIM verification (RFC 6376, with RFC 8301 and RFC 8463) over the raw message bytes.
// Only WebCrypto and fetch are used, so this runs in workerd without Node built-ins.
//
// Results follow RFC 8601 names:
// - pass: the signature verifies with a usable key.
// - fail: the signature, body hash or key was checked and is not acceptable (bad signature, body
//   changed, l= not covering the whole body, expired x=, revoked key).
// - permerror: the signature or key record is malformed or unsupported; retrying will not help.
// - temperror: the key could not be fetched (DNS failure); a later retry may succeed.
// - neutral: not evaluated (over the signature limit, or skipped by `select`), or the key is in
//   testing mode (t=y), which RFC 6376 §3.6.1 says must be treated like unsigned mail.

export type DkimResult = 'pass' | 'fail' | 'neutral' | 'temperror' | 'permerror'

export interface DkimSignatureResult {
  domain: string
  selector: string
  result: DkimResult
  reason: string
}

/** A TXT lookup. `missing` covers NXDOMAIN and an answer without TXT records. `ttl` is in seconds. */
export type TxtLookup =
  | { status: 'found'; records: string[]; ttl: number }
  | { status: 'missing'; ttl: number }
  | { status: 'error'; reason: string }

export interface KeyResolver {
  /** TXT records at `name`. Network and server failures are `error`, not exceptions. */
  txt(name: string): Promise<TxtLookup>
}

type Fetcher = (url: string, init: RequestInit) => Promise<Response>

/** TXT lookups through the DNS-over-HTTPS JSON API. */
export class DohResolver implements KeyResolver {
  constructor(
    // Look `fetch` up per call: workerd rejects a detached `fetch` bound to another `this`.
    private readonly fetcher: Fetcher = (url, init) => fetch(url, init),
    private readonly endpoint = 'https://cloudflare-dns.com/dns-query',
    private readonly timeoutMs = 5000,
  ) {}

  async txt(name: string): Promise<TxtLookup> {
    let response: Response
    try {
      response = await this.fetcher(`${this.endpoint}?name=${encodeURIComponent(name)}&type=TXT`, {
        headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch (error) {
      return { status: 'error', reason: `DNS query failed: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (!response.ok) {
      await response.body?.cancel()
      return { status: 'error', reason: `DNS query returned HTTP ${response.status}` }
    }
    let json: unknown
    try { json = await response.json() } catch { return { status: 'error', reason: 'DNS answer is not JSON' } }
    return dohAnswer(json)
  }
}

interface DohRecord { type?: unknown; TTL?: unknown; data?: unknown }

function dohAnswer(json: unknown): TxtLookup {
  if (typeof json !== 'object' || json === null) return { status: 'error', reason: 'DNS answer is malformed' }
  const { Status, Answer, Authority } = json as { Status?: unknown; Answer?: unknown; Authority?: unknown }
  // Negative answers are cached for the SOA record's TTL, capped at five minutes.
  const authority = Array.isArray(Authority) ? Authority as DohRecord[] : []
  const negativeTtl = Math.min(typeof authority[0]?.TTL === 'number' ? authority[0].TTL : 60, 300)
  if (Status === 3) return { status: 'missing', ttl: negativeTtl }
  if (Status !== 0) return { status: 'error', reason: `DNS status ${String(Status)}` }
  const answers = (Array.isArray(Answer) ? Answer as DohRecord[] : [])
    .filter(answer => answer?.type === 16 && typeof answer.data === 'string')
  if (!answers.length) return { status: 'missing', ttl: negativeTtl }
  const records: string[] = []
  for (const answer of answers) {
    const text = txtData(answer.data as string)
    if (text === undefined) return { status: 'error', reason: 'DNS answer has malformed TXT data' }
    records.push(text)
  }
  const ttl = Math.min(...answers.map(answer => typeof answer.TTL === 'number' ? answer.TTL : 0))
  return { status: 'found', records, ttl }
}

/** Joins the quoted character-strings of TXT presentation data: `"v=DKIM1; p=MIIB" "AQAB"`. */
export function txtData(data: string): string | undefined {
  if (!data.startsWith('"')) return data
  let out = ''
  let i = 0
  while (i < data.length) {
    if (data[i] === ' ') { i++; continue }
    if (data[i++] !== '"') return
    for (;;) {
      if (i >= data.length) return
      const c = data[i++]
      if (c === '"') break
      if (c !== '\\') { out += c; continue }
      const decimal = /^\d{3}/.exec(data.slice(i, i + 3))
      if (decimal) {
        out += String.fromCharCode(Number(decimal[0]))
        i += 3
      } else if (i < data.length) {
        out += data[i++]
      } else {
        return
      }
    }
  }
  return out
}

/** An in-memory TTL cache in front of another resolver. Failures are not cached. */
export class CachingResolver implements KeyResolver {
  private readonly entries = new Map<string, { expires: number; value: TxtLookup }>()

  constructor(
    private readonly inner: KeyResolver,
    private readonly options: { now?: () => number; maxEntries?: number; maxTtl?: number } = {},
  ) {}

  async txt(name: string): Promise<TxtLookup> {
    const key = name.toLowerCase()
    const now = (this.options.now ?? Date.now)()
    const hit = this.entries.get(key)
    if (hit && hit.expires > now) return hit.value
    this.entries.delete(key)
    const value = await this.inner.txt(name)
    if (value.status === 'error') return value
    const ttl = Math.min(Math.max(value.ttl, 0), this.options.maxTtl ?? 3600)
    if (ttl > 0) {
      while (this.entries.size >= (this.options.maxEntries ?? 512)) this.entries.delete(this.entries.keys().next().value!)
      this.entries.set(key, { expires: now + ttl * 1000, value })
    }
    return value
  }

  clear() { this.entries.clear() }
}

/** Shared per isolate, so a selector's key is fetched at most once per TTL. */
export const defaultKeyResolver = new CachingResolver(new DohResolver())

export interface VerifyOptions {
  resolver?: KeyResolver
  /** Verification time in Unix seconds. */
  now?: number
  /** At most this many signatures are evaluated; later ones are `neutral`. */
  maxSignatures?: number
  /** Evaluate only signatures whose d= passes; others are `neutral` and do not count toward the limit. */
  select?: (domain: string) => boolean
}

// A t= more than this far ahead of the clock is treated as bogus (RFC 6376 §3.5 allows ignoring it).
const futureSkew = 3600

/**
 * Verifies every DKIM-Signature field of `raw` (the message as received). Bare LF line endings are
 * read as CRLF, as SMTP delivers them. Returns one result per field in header order.
 */
export async function verifyDkim(raw: ArrayBuffer | Uint8Array | string, options: VerifyOptions = {}) {
  const context: Context = {
    message: parseMessage(binary(raw)),
    resolver: options.resolver ?? defaultKeyResolver,
    now: options.now ?? Math.floor(Date.now() / 1000),
    bodies: new Map(),
  }
  const limit = options.maxSignatures ?? 5
  let evaluated = 0
  return Promise.all(context.message.fields.filter(field => field.name === 'dkim-signature').map(field => {
    let signature: Signature
    try {
      signature = parseSignature(field)
    } catch (error) {
      return Promise.resolve(verdictOf(error, field))
    }
    const { domain, selector } = signature
    if (options.select && !options.select(domain))
      return Promise.resolve({ domain, selector, result: 'neutral' as const, reason: 'not evaluated: d= not selected' })
    if (++evaluated > limit)
      return Promise.resolve({ domain, selector, result: 'neutral' as const, reason: `not evaluated: over the limit of ${limit} signatures` })
    return verifySignature(context, field, signature).then(
      reason => ({ domain, selector, result: 'pass' as const, reason }),
      error => verdictOf(error, field, signature))
  }))
}

class Verdict extends Error {
  constructor(readonly result: Exclude<DkimResult, 'pass'>, reason: string) { super(reason) }
}

const permerror = (reason: string) => new Verdict('permerror', reason)
const fail = (reason: string) => new Verdict('fail', reason)

function verdictOf(error: unknown, field: Field, signature?: Signature): DkimSignatureResult {
  const tags = signature ? undefined : tryTags(field)
  return {
    domain: signature?.domain ?? (tags?.get('d') ?? '').toLowerCase(),
    selector: signature?.selector ?? tags?.get('s') ?? '',
    result: error instanceof Verdict ? error.result : 'permerror',
    reason: error instanceof Verdict ? error.message : `verification error: ${String(error)}`,
  }
}

// --- Message parsing -------------------------------------------------------------------------

interface Field { name: string; raw: string }
interface Message { fields: Field[]; byName: Map<string, number[]>; body: string }
interface Context {
  message: Message
  resolver: KeyResolver
  now: number
  bodies: Map<boolean, { length: number; hash: Promise<Uint8Array> }>
}

// Each byte becomes one UTF-16 unit, so string operations below are byte operations.
function binary(raw: ArrayBuffer | Uint8Array | string) {
  const bytes = typeof raw === 'string' ? new TextEncoder().encode(raw) : raw instanceof Uint8Array ? raw : new Uint8Array(raw)
  let out = ''
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return out
}

function octets(text: string) {
  const bytes = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i)
  return bytes
}

function parseMessage(source: string): Message {
  const text = source.replace(/\r?\n/g, '\r\n')
  const split = text.startsWith('\r\n') ? 0 : text.indexOf('\r\n\r\n')
  const header = split < 0 ? text : text.slice(0, split)
  const body = split < 0 ? '' : text.slice(split + (split ? 4 : 2))
  const fields: Field[] = []
  for (const line of header.split('\r\n')) {
    const last = fields.at(-1)
    if ((line.startsWith(' ') || line.startsWith('\t')) && last) {
      last.raw += '\r\n' + line
    } else if (line) {
      const colon = line.indexOf(':')
      fields.push({ name: colon < 0 ? '' : asciiLower(trimWsp(line.slice(0, colon))), raw: line })
    }
  }
  const byName = new Map<string, number[]>()
  fields.forEach((field, i) => {
    if (!field.name) return
    const list = byName.get(field.name)
    if (list) list.push(i)
    else byName.set(field.name, [i])
  })
  return { fields, byName, body }
}

// Never use \s or String#trim here: they also match bytes such as 0xA0 inside UTF-8 text.
function isWsp(code: number) { return code === 32 || code === 9 || code === 13 || code === 10 }

function trimWsp(text: string) {
  let start = 0
  let end = text.length
  while (start < end && isWsp(text.charCodeAt(start))) start++
  while (end > start && isWsp(text.charCodeAt(end - 1))) end--
  return text.slice(start, end)
}

const asciiLower = (text: string) => text.replace(/[A-Z]+/g, upper => upper.toLowerCase())
const stripWsp = (text: string) => text.replace(/[ \t\r\n]+/g, '')

// --- Canonicalization (RFC 6376 §3.4) --------------------------------------------------------

function canonHeader(raw: string, relaxed: boolean) {
  if (!relaxed) return raw + '\r\n'
  const colon = raw.indexOf(':')
  const name = asciiLower(trimWsp(raw.slice(0, colon)))
  const value = trimWsp(raw.slice(colon + 1).replace(/\r\n/g, '').replace(/[ \t]+/g, ' '))
  return `${name}:${value}\r\n`
}

function canonBody(body: string, relaxed: boolean) {
  if (relaxed) {
    body = body.replace(/[ \t]+/g, ' ').replace(/ \r\n/g, '\r\n')
    if (body.endsWith(' ')) body = body.slice(0, -1)
  }
  let end = body.length
  while (end >= 2 && body.charCodeAt(end - 2) === 13 && body.charCodeAt(end - 1) === 10) end -= 2
  // Simple turns an empty body into one CRLF; relaxed leaves it empty.
  return end || !relaxed ? body.slice(0, end) + '\r\n' : ''
}

// --- Tag lists (RFC 6376 §3.2) ---------------------------------------------------------------

function tagList(value: string) {
  const tags = new Map<string, string>()
  const specs = value.split(';')
  for (const [i, spec] of specs.entries()) {
    const text = trimWsp(spec)
    if (!text && i === specs.length - 1) break
    const equals = text.indexOf('=')
    const name = equals < 0 ? '' : trimWsp(text.slice(0, equals))
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name) || tags.has(name)) return
    tags.set(name, trimWsp(text.slice(equals + 1)))
  }
  return tags
}

function tryTags(field: Field) { return tagList(field.raw.slice(field.raw.indexOf(':') + 1)) }

function base64(value: string) {
  const text = stripWsp(value)
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 === 1) return
  try { return octets(atob(text)) } catch { return }
}

const colonList = (value: string) => value.split(':').map(item => asciiLower(trimWsp(item)))

// --- Signatures ------------------------------------------------------------------------------

type Algorithm = 'rsa-sha256' | 'ed25519-sha256'

interface Signature {
  algorithm: Algorithm
  signature: Uint8Array
  bodyHash: Uint8Array
  headerRelaxed: boolean
  bodyRelaxed: boolean
  domain: string
  selector: string
  headers: string[]
  identityDomain?: string
  length?: number
  timestamp?: number
  expiration?: number
}

const domainPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const selectorPattern = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*$/i

function parseSignature(field: Field): Signature {
  const tags = tryTags(field)
  if (!tags) throw permerror('malformed tag list')
  for (const tag of ['v', 'a', 'b', 'bh', 'd', 'h', 's'])
    if (!tags.has(tag)) throw permerror(`missing ${tag}= tag`)
  if (tags.get('v') !== '1') throw permerror('unsupported version')

  const domain = asciiLower(tags.get('d')!)
  const selector = tags.get('s')!
  if (domain.length > 253 || !domainPattern.test(domain)) throw permerror('malformed d= tag')
  if (!selectorPattern.test(selector) || selector.length + domain.length + 12 > 253) throw permerror('malformed s= tag')

  const algorithm = asciiLower(tags.get('a')!)
  if (algorithm === 'rsa-sha1') throw permerror('rsa-sha1 is not accepted (RFC 8301)')
  if (algorithm !== 'rsa-sha256' && algorithm !== 'ed25519-sha256') throw permerror('unsupported algorithm')

  const canonicalization = /^(simple|relaxed)(?:\/(simple|relaxed))?$/.exec(asciiLower(tags.get('c') ?? 'simple'))
  if (!canonicalization) throw permerror('unsupported canonicalization')

  const headers = colonList(tags.get('h')!)
  if (headers.some(name => !name)) throw permerror('malformed h= tag')
  if (!headers.includes('from')) throw permerror('h= does not sign From')

  let identityDomain: string | undefined
  if (tags.has('i')) {
    const at = tags.get('i')!.lastIndexOf('@')
    identityDomain = asciiLower(tags.get('i')!.slice(at + 1))
    if (at < 0 || (identityDomain !== domain && !identityDomain.endsWith('.' + domain)))
      throw permerror('i= is not within d=')
  }

  if (tags.has('q') && !colonList(tags.get('q')!).includes('dns/txt')) throw permerror('unsupported q= query method')

  const integer = (tag: string, digits: number) => {
    const value = tags.get(tag)
    if (value === undefined) return
    if (!new RegExp(`^\\d{1,${digits}}$`).test(value)) throw permerror(`malformed ${tag}= tag`)
    return Number(value)
  }
  // l= has up to 76 digits; anything past 2^53 is far beyond our 512 KiB limit anyway.
  const length = integer('l', 76)
  const timestamp = integer('t', 12)
  const expiration = integer('x', 12)
  if (timestamp !== undefined && expiration !== undefined && expiration < timestamp)
    throw permerror('x= is before t=')

  const signature = base64(tags.get('b')!)
  const bodyHash = base64(tags.get('bh')!)
  if (!signature?.length) throw permerror('malformed b= tag')
  if (bodyHash?.length !== 32) throw permerror('malformed bh= tag')

  return {
    algorithm, signature, bodyHash, domain, selector, headers, identityDomain, length, timestamp, expiration,
    headerRelaxed: canonicalization[1] === 'relaxed', bodyRelaxed: canonicalization[2] === 'relaxed',
  }
}

async function verifySignature(context: Context, field: Field, signature: Signature) {
  if (signature.expiration !== undefined && context.now > signature.expiration) throw fail('signature expired (x=)')
  if (signature.timestamp !== undefined && signature.timestamp > context.now + futureSkew)
    throw permerror('signature timestamp (t=) is in the future')

  const body = bodyDigest(context, signature.bodyRelaxed)
  if (signature.length !== undefined && signature.length < body.length)
    throw fail('l= covers only part of the body')
  if (signature.length !== undefined && signature.length > body.length)
    throw fail('l= is longer than the body')
  if (!equal(await body.hash, signature.bodyHash)) throw fail('body hash mismatch')

  const key = await publicKey(context, signature)
  const data = octets(signedHeaders(context.message, field, signature))
  let verified: boolean
  try {
    verified = signature.algorithm === 'rsa-sha256'
      ? await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key.key, signature.signature, data)
      : await crypto.subtle.verify('Ed25519', key.key, signature.signature, await crypto.subtle.digest('SHA-256', data))
  } catch {
    verified = false
  }
  if (!verified) throw fail('signature does not verify')
  if (key.testing) throw new Verdict('neutral', 'signature verifies, but the key is in testing mode (t=y)')
  return 'signature verified'
}

function bodyDigest(context: Context, relaxed: boolean) {
  let digest = context.bodies.get(relaxed)
  if (!digest) {
    const canonical = canonBody(context.message.body, relaxed)
    digest = {
      length: canonical.length,
      hash: crypto.subtle.digest('SHA-256', octets(canonical)).then(hash => new Uint8Array(hash)),
    }
    context.bodies.set(relaxed, digest)
  }
  return digest
}

function equal(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, i) => byte === b[i])
}

// h= picks instances from the bottom up. A name with no instance left adds nothing, so
// over-signing (listing a name more times than it occurs) blocks fields added in transit.
function signedHeaders(message: Message, field: Field, signature: Signature) {
  const left = new Map<string, number>()
  let data = ''
  for (const name of signature.headers) {
    const instances = message.byName.get(name)
    const count = left.get(name) ?? instances?.length ?? 0
    if (!instances || !count) continue
    left.set(name, count - 1)
    data += canonHeader(message.fields[instances[count - 1]].raw, signature.headerRelaxed)
  }
  // The signature field itself comes last, with the b= value emptied and no trailing CRLF.
  const colon = field.raw.indexOf(':')
  const unsigned = field.raw.slice(0, colon + 1) +
    field.raw.slice(colon + 1).replace(/(^|;)([ \t\r\n]*b[ \t\r\n]*=)[^;]*/, '$1$2')
  return data + canonHeader(unsigned, signature.headerRelaxed).slice(0, -2)
}

// --- Keys (RFC 6376 §3.6.1) ------------------------------------------------------------------

async function publicKey(context: Context, signature: Signature) {
  const name = `${signature.selector.toLowerCase()}._domainkey.${signature.domain}`
  let lookup: TxtLookup
  try {
    lookup = await context.resolver.txt(name)
  } catch (error) {
    lookup = { status: 'error', reason: String(error) }
  }
  if (lookup.status === 'error') throw new Verdict('temperror', `key lookup failed: ${lookup.reason}`)
  if (lookup.status === 'missing') throw permerror('no key record')
  if (lookup.records.length !== 1) throw permerror('several key records')

  const tags = tagList(lookup.records[0])
  if (!tags) throw permerror('malformed key record')
  if (tags.has('v') && tags.get('v') !== 'DKIM1') throw permerror('unsupported key record version')
  if (tags.has('h') && !colonList(tags.get('h')!).includes('sha256')) throw permerror('key does not allow sha256')
  const type = asciiLower(tags.get('k') ?? 'rsa')
  if (type !== (signature.algorithm === 'rsa-sha256' ? 'rsa' : 'ed25519')) throw permerror('key type does not match a=')
  if (tags.has('s') && !colonList(tags.get('s')!).some(service => service === '*' || service === 'email'))
    throw permerror('key is not for email')
  const flags = tags.has('t') ? colonList(tags.get('t')!) : []
  if (flags.includes('s') && signature.identityDomain !== undefined && signature.identityDomain !== signature.domain)
    throw permerror('key requires i= to use d= exactly (t=s)')
  if (!tags.has('p')) throw permerror('key record has no p= tag')
  if (!stripWsp(tags.get('p')!)) throw fail('key revoked')
  const bytes = base64(tags.get('p')!)
  if (!bytes) throw permerror('malformed p= tag')

  const key = signature.algorithm === 'rsa-sha256' ? await rsaKey(bytes) : await ed25519Key(bytes)
  return { key, testing: flags.includes('y') }
}

const rsaParams = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }

async function rsaKey(bytes: Uint8Array) {
  let key: CryptoKey
  try {
    key = await crypto.subtle.importKey('spki', bytes, rsaParams, false, ['verify'])
  } catch {
    // Some records publish a bare PKCS#1 RSAPublicKey instead of SubjectPublicKeyInfo.
    try {
      key = await crypto.subtle.importKey('spki', pkcs1ToSpki(bytes), rsaParams, false, ['verify'])
    } catch {
      throw permerror('malformed RSA key')
    }
  }
  const bits = (key.algorithm as CryptoKeyRsaKeyAlgorithm).modulusLength
  if (bits < 1024) throw permerror(`RSA key of ${bits} bits is below 1024`)
  if (bits > 8192) throw permerror(`RSA key of ${bits} bits is above 8192`)
  return key
}

async function ed25519Key(bytes: Uint8Array) {
  if (bytes.length !== 32) throw permerror('malformed Ed25519 key')
  try {
    return await crypto.subtle.importKey('raw', bytes, { name: 'Ed25519' }, false, ['verify'])
  } catch (error) {
    throw permerror(error instanceof Error && error.name === 'NotSupportedError'
      ? 'ed25519-sha256 is not supported by this runtime' : 'malformed Ed25519 key')
  }
}

function der(tag: number, content: Uint8Array) {
  const n = content.length
  const length = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : n < 0x10000 ? [0x82, n >> 8, n & 0xff]
    : [0x83, n >> 16, (n >> 8) & 0xff, n & 0xff]
  const out = new Uint8Array(1 + length.length + n)
  out.set([tag, ...length])
  out.set(content, 1 + length.length)
  return out
}

// SEQUENCE { SEQUENCE { rsaEncryption, NULL }, BIT STRING { 0 unused bits, RSAPublicKey } }
const rsaAlgorithm = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]

function pkcs1ToSpki(pkcs1: Uint8Array) {
  const bits = der(0x03, Uint8Array.from([0, ...pkcs1]))
  return der(0x30, Uint8Array.from([...rsaAlgorithm, ...bits]))
}
