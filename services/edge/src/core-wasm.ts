import type { LedgerCore } from './core'
import { HttpError } from './http'

export function wrapCore(core: { call<T>(fn: string, input: unknown): T }): LedgerCore {
  return {
    version: () => core.call('version', null),
    apply: (ops, op) => core.call('ledger.apply', { ops, op }),
    check: ops => core.call('ledger.check', { ops }),
    export: ops => core.call('ledger.export', { ops }),
  }
}

// TODO(M1-merge): build and depend on the workspace, then enable these imports:
// import { createCore } from '@peanut/core-wasm'
// import wasm from '@peanut/core-wasm/peanut_core.wasm'
// const instance = wrapCore(createCore(wasm))
export function ledgerCore(): LedgerCore {
  // return instance
  throw new HttpError(503, 'core_unavailable', 'The ledger core is unavailable')
}
