import type { Header } from 'postal-mime'

export const gmailConfirmationSender = 'forwarding-noreply@google.com'

export function domainName(value: string) {
  return value.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value)
}

export function senderDomain(address: string) {
  const at = address.lastIndexOf('@')
  const domain = address.slice(at + 1).toLowerCase()
  return at > 0 && !/[@\s<>]/.test(address.slice(0, at)) && domainName(domain) ? domain : undefined
}

// Split RFC 8601 result clauses without interpreting semicolons inside comments or quoted values.
function clauses(header: string) {
  const result: string[] = []
  let clause = ''
  let depth = 0
  let quoted = false
  for (let i = 0; i < header.length; i++) {
    const c = header[i]
    if (c === '\\' && (quoted || depth)) {
      if (++i >= header.length) return
      if (quoted) clause += c + header[i]
    } else if (depth) {
      if (c === '(') depth++
      if (c === ')') depth--
    } else if (c === '"') {
      quoted = !quoted
      clause += c
    } else if (quoted) {
      clause += c
    } else if (c === '(') {
      depth = 1
      clause += ' '
    } else if (c === ')') {
      return
    } else if (c === ';') {
      result.push(clause.trim())
      clause = ''
    } else {
      clause += c
    }
  }
  if (depth || quoted) return
  result.push(clause.trim())
  return result
}

type AuthResult = { method: string; result: string; properties: Map<string, string> }

function authenticationResults(headers: Header[]): AuthResult[] {
  // Cloudflare MX prepends its field. PostalMime preserves wire order and duplicates.
  // Trust only the first field. ARC-Authentication-Results are statements from earlier hops;
  // Cloudflare's arc=pass alone does not authenticate an individual previous DKIM result.
  const first = headers.find(header => header.key === 'authentication-results')
  const [receiver, ...results] = (first && clauses(first.value)) || []
  if (!receiver || !/^mx\.cloudflare\.net(?:\s+1)?$/i.test(receiver)) return []
  if (results.length === 1 && /^none$/i.test(results[0])) return []
  const parsed: AuthResult[] = []
  for (const clause of results) {
    const method = /^([a-z][a-z0-9_-]*)(?:\s*\/\s*\d+)?\s*=\s*([a-z][a-z0-9_-]*)/i.exec(clause)
    if (!method) return []
    const properties = new Map<string, string>()
    let rest = clause.slice(method[0].length)
    while (rest) {
      const prop = /^\s+(reason|[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s";]+))/i.exec(rest)
      if (!prop) return []
      const name = prop[1].toLowerCase()
      if (properties.has(name)) return []
      properties.set(name, (prop[2]?.replace(/\\(.)/g, '$1') ?? prop[3]).toLowerCase())
      rest = rest.slice(prop[0].length)
    }
    parsed.push({ method: method[1].toLowerCase(), result: method[2].toLowerCase(), properties })
  }
  return parsed
}

export function senderAllowed(headers: Header[], from: string, envelope: string,
  verified: boolean, allowlisted: boolean) {
  const domain = senderDomain(from)
  if (!domain) return false
  const results = authenticationResults(headers)
  const dkim = results.some(({ method, result, properties }) => {
    if (method !== 'dkim' || result !== 'pass') return false
    const identity = properties.get('header.i')
    const signedBy = properties.get('header.d') ?? identity?.split('@').at(-1)
    return signedBy === domain
  })
  if (from === gmailConfirmationSender) return dkim
  if (allowlisted && dkim) return true
  // A verified address alone is forgeable. Require authentication of its sender domain.
  // For SPF require the authenticated envelope mailbox to equal the verified From.
  return verified && (dkim || (envelope.toLowerCase() === from && results.some(({ method, result, properties }) =>
    method === 'spf' && result === 'pass' && properties.get('smtp.mailfrom') === from)))
}
