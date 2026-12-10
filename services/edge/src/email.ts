import PostalMime, { addressParser, type Email } from 'postal-mime'
import type { Bindings } from './env'
import { gmailConfirmationSender, senderAllowed, senderDomain } from './email-policy'
import { ledgerClient } from './ledger-client'
import { Registry } from './registry'

export const maxEmailBytes = 512 * 1024

export function parseMime(raw: ArrayBuffer | Uint8Array | string) {
  return PostalMime.parse(raw, { forceRfc822Attachments: true, maxNestingDepth: 32, maxPartCount: 128, maxHeadersSize: 64 * 1024 })
}

export function emailInput(mail: Email) {
  return {
    from: (mail.from?.address ?? '').toLowerCase(),
    to: (mail.to ?? []).flatMap(address => address.group
      ? address.group.map(member => member.address) : [address.address]),
    subject: mail.subject ?? '',
    date: mail.date ?? null,
    message_id: mail.messageId ?? null,
    text: mail.text ?? null,
    html: mail.html ?? null,
    // The core only needs the Message-ID fallback. Authentication was checked at the Worker boundary.
    headers: mail.headers.filter(header => header.key === 'message-id'),
  }
}

export type EmailInput = ReturnType<typeof emailInput>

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
  if (!await registry.allowInbound(token)) return message.setReject('Inbound rate limit exceeded')

  const raw = await readMime(message.raw)
  if (!raw) return message.setReject('Message exceeds 512 KB')
  let mail: Email
  try { mail = await parseMime(raw) } catch { return message.setReject('Invalid MIME message') }
  const input = emailInput(mail)
  const fromDomain = senderDomain(input.from)
  const fromFields = mail.headers.filter(header => header.key === 'from')
  if (!fromDomain || fromFields.length !== 1 || addressParser(fromFields[0].value).length !== 1)
    return message.setReject('Unauthorized sender')
  const trust = input.from === gmailConfirmationSender ? { verified: 0, allowlisted: 0 }
    : await registry.inboundTrust(user, input.from, fromDomain)
  // DKIM is verified over the raw bytes. A failed key lookup throws TemporaryAuthError: Cloudflare then
  // answers 4xx and the sender retries, so DNS trouble neither bounces nor admits the message.
  if (!await senderAllowed(mail.headers, input.from, message.from, !!trust.verified, !!trust.allowlisted, raw))
    return message.setReject('Unauthorized sender')
  await ledgerClient(env.LEDGER.getByName(user)).ingestEmail(input, env.RAW_EMAIL_KEY ? raw : null)
}
