import { expect, it } from 'vitest'
import { parseMime } from '../src/email'
import { fieldValue, maxHeaderBytes, readRawMessage } from '../src/raw-message'

const message = `From: Example Bank <alerts@example-bank.test>
To: customer@example.org
Subject: Card
 alert à
Received: by relay-1
Received: by relay-2
Date: Wed, 09 Dec 2026 09:30:00 +0800
Content-Type: text/plain; charset=UTF-8

Kind: purchase
From: not a header
`

it('reads fields, folds and the body once, with CRLF line breaks', async () => {
  const read = readRawMessage(message)
  expect(read.ambiguity).toBeUndefined()
  expect(read.fields.map(field => field.name)).toEqual(['from', 'to', 'subject', 'received', 'received', 'date', 'content-type'])
  expect(read.fields[2].raw).toBe('Subject: Card\r\n alert \xc3\xa0')
  expect(fieldValue(read.fields[2])).toBe('Card alert à')
  expect(read.byName.get('received')).toEqual([3, 4])
  expect(read.body).toBe('Kind: purchase\r\nFrom: not a header\r\n')
  expect(new TextDecoder().decode(read.bytes)).toBe(message.replace(/\n/g, '\r\n'))
  // PostalMime reads the same bytes into the same fields and body.
  const mail = await parseMime(read.bytes)
  expect(mail.headers.map(header => header.key)).toEqual(read.fields.map(field => field.name))
  expect(mail.text).toBe('Kind: purchase\nFrom: not a header\n')
  expect(readRawMessage(read)).toBe(read)
})

it.each([
  ['whitespace in a field name', 'From : attacker@evil.test\n', 'malformed header line'],
  ['a field name with a space inside', 'X Note: a\n', 'malformed header line'],
  ['a line that is not a field', 'not a header line\n', 'malformed header line'],
  ['an mbox From line', 'From alerts@example-bank.test Wed Dec  9 09:30:00 2026\n', 'malformed header line'],
  ['an empty field name', ': value\n', 'malformed header line'],
  ['a whitespace-only line', 'X-Note: a\n \n', 'whitespace-only header line'],
  ['a bare CR', 'X-Note: a\rFrom: attacker@evil.test\n', 'bare CR or NUL in the header'],
  ['a NUL', 'X-Note: a\0b\n', 'bare CR or NUL in the header'],
  ['a second From', 'From: attacker@evil.test\n', 'duplicate from field'],
  ['a second Subject', 'subject: Refund\n', 'duplicate subject field'],
  ['a second Content-Type', 'Content-Type: text/html\n', 'duplicate content-type field'],
  ['a second To', 'To: other@example.org\n', 'duplicate to field'],
  ['a second Date', 'Date: Thu, 10 Dec 2026 09:30:00 +0800\n', 'duplicate date field'],
])('refuses %s in the header block', (_, added, ambiguity) => {
  expect(readRawMessage(added + message).ambiguity).toBe(ambiguity)
  // Anywhere before the empty line, not only at the top.
  expect(readRawMessage(message.replace('Date:', added + 'Date:')).ambiguity).toBe(ambiguity)
})

it('ends the header block at the first empty line only', () => {
  const read = readRawMessage('From: a@example.org\n\nSubject: in the body\n\nFrom: b@example.org\n')
  expect(read.ambiguity).toBeUndefined()
  expect(read.fields.map(field => field.name)).toEqual(['from'])
  expect(read.body).toBe('Subject: in the body\r\n\r\nFrom: b@example.org\r\n')
  expect(readRawMessage('From: a@example.org').body).toBe('')
  expect(readRawMessage('\nFrom: a@example.org\n').fields).toEqual([])
  expect(readRawMessage(' folded\n' + message).ambiguity).toBe('continuation line before the first field')
  // A bare CR in the body belongs to the body and is kept as received.
  expect(readRawMessage('From: a@example.org\n\na\rb\n').body).toBe('a\rb\r\n')
})

it('refuses a header block over 64 KiB without splitting it into fields', async () => {
  const header = (size: number) => {
    const fields = 'From: a@example.org\n'
    const filler = 'X-F: ' + 'x'.repeat(70) + '\n'
    let text = fields
    while (text.replace(/\n/g, '\r\n').length + filler.length + 1 <= size) text += filler
    const length = text.replace(/\n/g, '\r\n').length - 2
    return text + 'X-Last: ' + 'y'.repeat(size - length - 2 - 8) + '\n\nbody\n'
  }
  const fits = readRawMessage(header(maxHeaderBytes))
  expect(fits.ambiguity).toBeUndefined()
  expect(fits.body).toBe('body\r\n')
  const over = readRawMessage(header(maxHeaderBytes + 1))
  expect(over).toMatchObject({ ambiguity: 'header block over 64 KiB', fields: [], body: 'body\r\n' })
  expect(over.byName.size).toBe(0)
  // 130,000 one-line fields are refused at the same cap.
  expect(readRawMessage('X: y\n'.repeat(130_000) + '\nbody').ambiguity).toBe('header block over 64 KiB')
  // The cap counts line breaks, which PostalMime's own 64 KiB limit does not, so it is the stricter of the two.
  expect((await parseMime(over.bytes)).headers.length).toBeGreaterThan(800)
})
