import { domainName } from './email-policy'
import { field, HttpError, invalid, json, readBody } from './http'
import type { ledgerClient } from './ledger-client'
import type { Registry } from './registry'

const accountPattern = /^(Assets|Liabilities|Equity|Income|Expenses)(:[A-Z0-9][A-Za-z0-9-]*)+$/
const bankPattern = /^[a-z0-9-]{1,80}$/
const ruleIdPattern = /^[a-zA-Z0-9_-]{1,80}$/

function accountField(body: Record<string, unknown>) {
  const account = field(body, 'account', 255)
  if (!accountPattern.test(account)) invalid('Invalid account')
  return account
}

export async function emailSettings(request: Request, path: string, registry: Registry, user: string,
  ledger: ReturnType<typeof ledgerClient>) {
  const [collection, id, last4, extra] = path.slice('/v1/settings/'.length).split('/')
  if (request.method === 'GET' && id === undefined) {
    if (collection === 'allowlist') return json({ domains: await registry.allowedSenders(user) })
    if (collection === 'account-hints') return json({ account_hints: (await ledger.emailSettings()).account_hints })
    if (collection === 'category-rules') return json({ category_rules: (await ledger.emailSettings()).category_rules })
  }
  const put = request.method === 'PUT'
  if (id && extra === undefined && (put || request.method === 'DELETE')) {
    if (collection === 'allowlist' && last4 === undefined) {
      const domain = id.toLowerCase()
      if (!domainName(domain)) invalid('Invalid sender domain')
      await registry.setAllowedSender(user, domain, put)
      return new Response(null, { status: 204 })
    }
    if (collection === 'account-hints' && last4 !== undefined) {
      if (!bankPattern.test(id) || !(last4 === 'default' || /^\d{4}$/.test(last4))) invalid('Invalid bank or card suffix')
      const account = put ? accountField(await readBody(request)) : null
      if (account && !/^(Assets|Liabilities):/.test(account)) invalid('Invalid source account')
      await ledger.setAccountHint(id, last4 === 'default' ? '' : last4, account)
      return new Response(null, { status: 204 })
    }
    if (collection === 'category-rules' && last4 === undefined) {
      if (!ruleIdPattern.test(id)) invalid('Invalid rule ID')
      if (put) {
        const body = await readBody(request)
        const pattern = field(body, 'match', 512).trim()
        const priority = body.priority
        if (typeof priority !== 'number' || !Number.isSafeInteger(priority)) invalid('Invalid priority')
        if (/[\x00-\x1f\x7f]/.test(pattern)) invalid('Invalid match')
        await ledger.setCategoryRule(id, { match: pattern, priority, account: accountField(body) })
      } else {
        await ledger.setCategoryRule(id, null)
      }
      return new Response(null, { status: 204 })
    }
  }
  throw new HttpError(404, 'not_found', 'Unknown settings route')
}
