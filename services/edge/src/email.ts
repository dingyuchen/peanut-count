import PostalMime, { addressParser, type Email } from 'postal-mime'
import type { Bindings } from './env'
import { gmailConfirmationSender, senderAllowed, senderDomain } from './email-policy'
import { ledgerClient } from './ledger-client'
import { Registry } from './registry'

export const maxEmailBytes = 512 * 1024

export function parseMime(raw: ArrayBuffer | Uint8Array | string) {
  return PostalMime.parse(raw, { forceRfc822Attachments: true, maxNestingDepth: 32, maxPartCount: 128, maxHeadersSize: 64 * 1024 })
}

export function emailInput(mail: Email, forwarded = false) {
  return {
    from: (mail.from?.address ?? '').toLowerCase(),
    to: (mail.to ?? []).flatMap(address => address.group
      ? address.group.map(member => member.address) : [address.address]),
    subject: mail.subject ?? '',
    date: mail.date ?? null,
    message_id: mail.messageId ?? null,
    text: mail.text ?? null,
    html: mail.html ?? null,
    forwarded,
    // The core only needs the Message-ID fallback. Authentication was checked at the Worker boundary.
    headers: mail.headers.filter(header => header.key === 'message-id'),
  }
}

export type EmailInput = ReturnType<typeof emailInput>
export type EmailDelivery = { email: EmailInput; raw: ArrayBuffer | null; rawFingerprint: string; rateLimited: boolean }

function singleSender(mail: Email) {
  const from = mail.headers.filter(header => header.key === 'from')
  return from.length === 1 && addressParser(from[0].value).length === 1 && !!mail.from?.address
}

export async function attachedOriginal(mail: Email) {
  const messages = mail.attachments.filter(attachment => attachment.mimeType === 'message/rfc822')
  if (messages.length !== 1) return null
  try {
    const original = await parseMime(messages[0].content)
    if (singleSender(original)) return emailInput(original, true)
  } catch {
    // The wrapper is still available for review when its attachment is malformed.
  }
  return null
}

export async function rawMimeFingerprint(raw: ArrayBuffer) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)),
    byte => byte.toString(16).padStart(2, '0')).join('')
}

async function readMime(stream: ReadableStream<Uint8Array>) {
  // Cloudflare reports rawSize up front. Also bound the actual stream.
  const reader = stream.getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxEmailBytes) {
        await reader.cancel()
        return null
      }
      chunks.push(new Uint8Array(value))
    }
  } finally { reader.releaseLock() }
  return new Blob(chunks).arrayBuffer()
}

export async function receiveEmail(message: ForwardableEmailMessage, env: Bindings) {
  if (message.rawSize > maxEmailBytes) return message.setReject('Message exceeds 512 KB')
  const [local, domain, extra] = message.to.toLowerCase().split('@')
  const token = /^tx\+([a-f0-9]{32})$/.exec(local)?.[1]
  if (!token || extra !== undefined || domain !== env.INGEST_DOMAIN.toLowerCase())
    return message.setReject('Unknown recipient')

  const registry = new Registry(env.REGISTRY)
  const user = await registry.inboundUser(token)
  if (!user) return message.setReject('Unknown recipient')
  const reject = async (reason: string) => {
    const allowed = await registry.allowInbound(token)
    message.setReject(allowed ? reason : 'Inbound rejection limit exceeded')
  }

  const raw = await readMime(message.raw)
  if (!raw) return message.setReject('Message exceeds 512 KB')
  let mail: Email
  try { mail = await parseMime(raw) } catch { return reject('Invalid MIME message') }
  const input = emailInput(mail)
  const fromDomain = senderDomain(input.from)
  if (!fromDomain || !singleSender(mail)) return reject('Unauthorized sender')
  const trust = input.from === gmailConfirmationSender ? { verified: 0, allowlisted: 0 }
    : await registry.inboundTrust(user, input.from, fromDomain)
  // DKIM is verified over the raw bytes before the authenticated budget is touched (finding 6). A failed key
  // lookup throws TemporaryAuthError: Cloudflare then answers 4xx and the sender retries. Such mail is neither
  // admitted nor bounced, and counts against neither budget.
  if (!await senderAllowed(mail.headers, input.from, message.from, !!trust.verified, !!trust.allowlisted, raw))
    return reject('Unauthorized sender')

  // Authenticated mail is stored even over budget, never bounced: past 200 an hour it waits for review, and past the
  // 1,000 ceiling its encrypted raw copy is not kept either, which bounds R2 writes to 1,000 a token-hour.
  const budget = await registry.authenticatedInbound(token)
  if (budget === 'ceiling') console.warn(JSON.stringify({ event: 'email_inbound_ceiling', user }))
  // The attached From describes the trusted user's original. It cannot authenticate the wrapper.
  const email = (trust.verified ? await attachedOriginal(mail) : null) ?? input
  await ledgerClient(env.LEDGER.getByName(user)).ingestEmail({
    email, raw: env.RAW_EMAIL_KEY && budget !== 'ceiling' ? raw : null, rawFingerprint: await rawMimeFingerprint(raw),
    rateLimited: budget !== 'parse',
  })
}
