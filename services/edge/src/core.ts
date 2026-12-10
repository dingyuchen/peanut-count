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
}
export interface LedgerCore {
  version(): { core: string; format: number }
  apply(ops: Op[], op: Op): Applied
  check(ops: Op[]): { ok: true }
  export(ops: Op[]): { beancount: string }
}
