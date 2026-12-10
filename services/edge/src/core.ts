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
export interface StateSummary {
  format: number
  directives: Record<Status, number>
  aliases: (Alias & { pattern: string; merge_op: string })[]
  merges: { merge_op: string; keep: string; absorb: string; auto: boolean; undoable: boolean }[]
}
export interface LedgerCore {
  version(): { core: string; format: number }
  apply(ops: Op[], op: Op): Applied
  check(ops: Op[]): { ok: true }
  export(ops: Op[]): { beancount: string }
  stateSummary(ops: Op[]): StateSummary
}
