import type { AccountHint, CategoryRule } from './core'
import { domainName } from './email-policy'
import { field, HttpError, invalid, json, object, readBody } from './http'
import type { ledgerClient } from './ledger-client'
import { isMailboxProvider } from './mailbox-domains'
import type { Registry } from './registry'

const accountPattern = /^(Assets|Liabilities|Equity|Income|Expenses)(:[A-Z0-9][A-Za-z0-9-]*)+$/
const bankPattern = /^[a-z0-9-]{1,80}$/
const ruleIdPattern = /^[a-zA-Z0-9_-]{1,80}$/

function accountField(body: Record<string, unknown>) {
  const account = field(body, 'account', 255)
  if (!accountPattern.test(account)) invalid('Invalid account')
  return account
}

function distinct<T>(list: T[], key: (item: T) => string) {
  if (new Set(list.map(key)).size !== list.length) invalid('Duplicate settings item')
  return list
}

function sender(value: unknown) {
  if (typeof value !== 'string') invalid('Invalid sender domain')
  const domain = value.trim().toLowerCase()
  if (!domainName(domain) || isMailboxProvider(domain)) invalid('Expected a bank sender domain')
  return domain
}

function accountHint(value: unknown): AccountHint {
  if (!object(value)) invalid('Invalid account hint')
  const { bank, card_last4 } = value
  if (typeof bank !== 'string' || !bankPattern.test(bank)) invalid('Invalid bank')
  if (typeof card_last4 !== 'string' || !/^(?:\d{4})?$/.test(card_last4)) invalid('Invalid card_last4')
  const account = accountField(value)
  if (!/^(Assets|Liabilities):/.test(account)) invalid('Invalid source account')
  return { bank, card_last4, account }
}

function categoryRule(value: unknown): CategoryRule {
  if (!object(value)) invalid('Invalid category rule')
  const { id, priority } = value
  if (typeof id !== 'string' || !ruleIdPattern.test(id)) invalid('Invalid rule ID')
  if (typeof priority !== 'number' || !Number.isSafeInteger(priority)) invalid('Invalid priority')
  const match = field(value, 'match', 512).trim()
  if (/[\x00-\x1f\x7f]/.test(match)) invalid('Invalid match')
  return { id, priority, match, account: accountField(value) }
}

export async function emailSettings(request: Request, path: string, registry: Registry, user: string,
  ledger: ReturnType<typeof ledgerClient>) {
  if (path === '/v1/settings') {
    if (request.method === 'GET') {
      const [settings, allowed_senders] = await Promise.all([ledger.emailSettings(), registry.allowedSenders(user)])
      return json({ ...settings, allowed_senders })
    }
    if (request.method === 'PATCH') {
      const { auto_merge } = await readBody(request)
      if (typeof auto_merge !== 'boolean') invalid('Invalid auto_merge')
      await ledger.setAutoMerge(auto_merge)
      return new Response(null, { status: 204 })
    }
  }
  if (request.method === 'PUT') {
    if (path === '/v1/settings/allowed_senders') {
      const { allowed_senders } = await readBody(request)
      if (!Array.isArray(allowed_senders)) invalid('Expected an allowed_senders array')
      const domains = distinct(allowed_senders.map(sender), domain => domain)
      return json({ allowed_senders: await registry.replaceAllowedSenders(user, domains) })
    }
    if (path === '/v1/settings/account_hints') {
      const { account_hints } = await readBody(request)
      if (!Array.isArray(account_hints)) invalid('Expected an account_hints array')
      const hints = distinct(account_hints.map(accountHint), item => item.bank + '/' + item.card_last4)
      return json({ account_hints: await ledger.replaceAccountHints(hints) })
    }
    if (path === '/v1/settings/category_rules') {
      const { category_rules } = await readBody(request)
      if (!Array.isArray(category_rules)) invalid('Expected a category_rules array')
      const rules = distinct(category_rules.map(categoryRule), item => item.id)
      return json({ category_rules: await ledger.replaceCategoryRules(rules) })
    }
  }
  throw new HttpError(404, 'not_found', 'Unknown settings route')
}
