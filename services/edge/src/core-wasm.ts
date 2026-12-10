import { createCore } from '@peanut/core-wasm'
import wasm from '@peanut/core-wasm/peanut_core.wasm'
import type { LedgerCore } from './core'

export function wrapCore(core: { call<T>(fn: string, input: unknown): T }): LedgerCore {
  return {
    version: () => core.call('version', null),
    apply: (ops, op) => core.call('ledger.apply', { ops, op }),
    check: ops => core.call('ledger.check', { ops }),
    export: ops => core.call('ledger.export', { ops }),
  }
}

// Instantiated on first use, so Worker requests that never touch a ledger skip the WASM start-up cost.
let instance: LedgerCore | undefined
export function ledgerCore(): LedgerCore {
  return instance ??= wrapCore(createCore(wasm))
}
