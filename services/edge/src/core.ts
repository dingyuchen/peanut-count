import type { EmailInput } from './email'

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export interface Op { op_id: string; body: Json }
export interface DirectiveRow {
  id: string; type: string; date: string; flag: string | null; payee: string | null
  narration: string | null; meta: string | null; links: string | null; tags: string | null; status: string
}
export interface PostingRow {
  directive_id: string; idx: number; account: string; units_num: string; units_ccy: string
  cost_num: string | null; cost_ccy: string | null; price_num: string | null; price_ccy: string | null
}
export interface Applied {
  body: Json; directives: DirectiveRow[]; postings: PostingRow[]
  status_changes: { id: string; status: string }[]
  alias_changes?: { pattern: string; alias: { payee: string; account: string | null } | null }[]
}
export type AccountHint = { bank: string; card_last4: string; account: string }
export type CategoryRule = { id: string; priority: number; match: string; account: string }
export interface EmailLookups {
  account_hints: AccountHint[]
  category_rules: CategoryRule[]
  merchant_aliases: { pattern: string; payee: string; account: string | null }[]
  payee_history: { payee: string; source_account: string; account: string }[]
}
export type GmailConfirmation = { code: string; link: string }
export type EmailParse = { fingerprint: string; snippet: string } & (
  { status: 'parsed'; op_body: Json }
  | { status: 'needs_review' }
  | { status: 'gmail_confirmation'; gmail_confirmation: GmailConfirmation })
export interface LedgerCore {
  version(): { core: string; format: number }
  apply(ops: Op[], op: Op): Applied
  check(ops: Op[]): { ok: true }
  export(ops: Op[]): { beancount: string }
  fingerprint(email: EmailInput): { fingerprint: string }
  parseEmail(email: EmailInput, lookups: EmailLookups): EmailParse
}
