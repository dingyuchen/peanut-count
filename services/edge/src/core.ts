import type { EmailInput } from './email'

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
// `body` is a format 2 op (`{"op": "create" | "amend" | ..., ...}`) or a v1 bare entry, read as a create.
// See crates/peanut-core/OPS.md. The core returns and the DO stores the canonical format 2 body.
export interface Op { op_id: string; body: Json }
export type Status = 'active' | 'voided' | 'merged'
export interface Alias { payee: string; account: string | null }
export interface DirectiveRow {
  id: string; type: string; date: string; flag: string | null; payee: string | null
  narration: string | null; meta: string | null; links: string | null; tags: string | null; status: Status
}
export interface PostingRow {
  directive_id: string; idx: number; account: string; units_num: string; units_ccy: string
  cost_num: string | null; cost_ccy: string | null; price_num: string | null; price_ccy: string | null
}
export interface Applied {
  body: Json; directives: DirectiveRow[]; postings: PostingRow[]
  status_changes: { id: string; status: Status }[]
  // `alias: null` means the pattern no longer has a learned alias.
  alias_changes: { pattern: string; alias: Alias | null }[]
}
export type MerchantAlias = { pattern: string; payee: string; account: string | null }
// The matcher's inputs for `ledger.apply` (OPS.md "Matcher"). `merge_op_id` names the automatic merge, if any.
export interface MatchRequest {
  source: 'email' | 'device'
  settings: { auto_merge: boolean }
  merchant_aliases: MerchantAlias[]
  merge_op_id: string
}
export interface MatchCandidate {
  id: string; relation: 'keep' | 'absorb' | 'settle' | 'duplicate'; score: number; exact_amount: boolean
  days: number; merchant: number; via_alias: boolean; auto: boolean
}
export type MatchResult = ({ outcome: 'create' } | { outcome: 'merge'; keep: string; absorb: string }
  | { outcome: 'create_with_hint'; possible_duplicate_of: string[] })
  & { candidates: MatchCandidate[]; merge_rejected?: string }
// With a match request, `match` reports the outcome and `merge` is the automatic merge committed right after the op.
export interface Matched extends Applied {
  match?: MatchResult
  merge?: Applied & { op_id: string }
}
export interface StateSummary {
  format: number
  directives: Record<Status, number>
  aliases: (Alias & { pattern: string; merge_op: string })[]
  merges: { merge_op: string; keep: string; absorb: string; auto: boolean; undoable: boolean }[]
}
export type AccountHint = { bank: string; card_last4: string; account: string }
export type CategoryRule = { id: string; priority: number; match: string; account: string }
export interface EmailLookups {
  account_hints: AccountHint[]
  category_rules: CategoryRule[]
  merchant_aliases: MerchantAlias[]
  payee_history: { payee: string; source_account: string; account: string }[]
}
export type GmailConfirmation = { code: string; link: string }
export type ParsedEmailFields = {
  bank: string; date: string; amount: string; currency: string; merchant: string; card_last4?: string
  kind: 'purchase' | 'refund' | 'transfer' | 'auth_hold' | 'reversal'; outflow: boolean
}
export type EmailParse = { fingerprint: string; snippet: string; parsed_fields?: ParsedEmailFields } & (
  { status: 'parsed'; op_body: Json }
  | { status: 'needs_review'; review_reason?: string }
  | { status: 'gmail_confirmation'; gmail_confirmation: GmailConfirmation })
export interface LedgerCore {
  version(): { core: string; format: number }
  apply(ops: Op[], op: Op, match?: MatchRequest): Matched
  check(ops: Op[]): { ok: true }
  export(ops: Op[]): { beancount: string }
  stateSummary(ops: Op[]): StateSummary
  fingerprint(email: EmailInput): { fingerprint: string }
  parseEmail(email: EmailInput, lookups: EmailLookups): EmailParse
}
