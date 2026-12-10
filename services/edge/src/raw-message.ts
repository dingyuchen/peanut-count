// One reading of a received message, shared by DKIM verification and MIME parsing. DKIM hashes `bytes`,
// PostalMime parses the same `bytes`, and a header block the two could split differently is refused, so a
// signature can never cover one From, Subject or body while the parser reads another.
import PostalMime from 'postal-mime'

/** PostalMime's header limit. A longer header block is refused before it is split into fields. */
export const maxHeaderBytes = 64 * 1024

export function parseMime(raw: ArrayBuffer | Uint8Array | string) {
  return PostalMime.parse(raw, { forceRfc822Attachments: true, maxNestingDepth: 32, maxPartCount: 128, maxHeadersSize: maxHeaderBytes })
}

export interface RawField {
  /** Lowercased field name. */
  name: string
  /** The field as received, folding included, without its final CRLF. One UTF-16 unit per byte. */
  raw: string
}

export interface RawMessage {
  /** The message with every line break written as CRLF. */
  bytes: Uint8Array<ArrayBuffer>
  fields: RawField[]
  /** Field indexes by name, top to bottom. */
  byName: Map<string, number[]>
  /** The body after the first empty line. One UTF-16 unit per byte. */
  body: string
  /** Set when the header block is ambiguous. Such mail is rejected before anything reads it. */
  ambiguity?: string
}

// RFC 5322 §3.6 and RFC 2045 fields that occur at most once. A copy added above a signed field would be
// unsigned, and readers disagree on which copy wins.
export const singletonFields = ['from', 'sender', 'reply-to', 'to', 'cc', 'bcc', 'subject', 'date', 'message-id',
  'in-reply-to', 'references', 'mime-version', 'content-type', 'content-transfer-encoding']

const fieldName = /^[!-9;-~]+$/

// Each byte becomes one UTF-16 unit, so string operations on the result are byte operations.
export function binary(raw: ArrayBuffer | Uint8Array | string) {
  const bytes = typeof raw === 'string' ? new TextEncoder().encode(raw) : raw instanceof Uint8Array ? raw : new Uint8Array(raw)
  let out = ''
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return out
}

export function octets(text: string) {
  const bytes = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i)
  return bytes
}

/** Reads `raw` once. Bare LF line breaks become CRLF, as SMTP delivers them. */
export function readRawMessage(raw: ArrayBuffer | Uint8Array | string | RawMessage): RawMessage {
  if (typeof raw === 'object' && 'fields' in raw) return raw
  const text = binary(raw).replace(/\r?\n/g, '\r\n')
  const split = text.startsWith('\r\n') ? 0 : text.indexOf('\r\n\r\n')
  const header = split < 0 ? text : text.slice(0, split)
  const body = split < 0 ? '' : text.slice(split + (split ? 4 : 2))
  if (header.length > maxHeaderBytes)
    return { bytes: octets(text), fields: [], byName: new Map(), body, ambiguity: 'header block over 64 KiB' }
  const fields: RawField[] = []
  let ambiguity: string | undefined
  if (/\r(?!\n)|\0/.test(header)) ambiguity = 'bare CR or NUL in the header'
  for (const line of header.split('\r\n')) {
    if (!line) continue
    const last = fields.at(-1)
    if (line.startsWith(' ') || line.startsWith('\t')) {
      if (!last) ambiguity ??= 'continuation line before the first field'
      else if (!/[^ \t]/.test(line)) ambiguity ??= 'whitespace-only header line'
      else last.raw += '\r\n' + line
      continue
    }
    const colon = line.indexOf(':')
    if (colon < 0 || !fieldName.test(line.slice(0, colon))) {
      ambiguity ??= 'malformed header line'
      continue
    }
    fields.push({ name: line.slice(0, colon).toLowerCase(), raw: line })
  }
  const byName = new Map<string, number[]>()
  fields.forEach((field, i) => {
    const list = byName.get(field.name)
    if (list) list.push(i)
    else byName.set(field.name, [i])
  })
  const duplicate = singletonFields.find(name => (byName.get(name)?.length ?? 0) > 1)
  if (duplicate) ambiguity ??= `duplicate ${duplicate} field`
  return { bytes: octets(text), fields, byName, body, ambiguity }
}

/** The unfolded field body, decoded as UTF-8, for address parsing. */
export function fieldValue(field: RawField) {
  const value = field.raw.slice(field.raw.indexOf(':') + 1).replace(/\r\n/g, '')
  let start = 0
  let end = value.length
  while (start < end && (value[start] === ' ' || value[start] === '\t')) start++
  while (end > start && (value[end - 1] === ' ' || value[end - 1] === '\t')) end--
  return new TextDecoder().decode(octets(value.slice(start, end)))
}
