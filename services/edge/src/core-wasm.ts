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

// TODO(M1-merge): add `"@peanut/core-wasm": "0.1.0"` to dependencies, make the edge build/test/lint tasks
// depend on `@peanut/core-wasm#build` in turbo.json, enable these imports, return `instance` below and drop
// the HttpError import. Verified against m1-core: all edge tests pass with the real core.
// import { createCore } from '@peanut/core-wasm'
// import wasm from '@peanut/core-wasm/peanut_core.wasm'
// const instance = wrapCore(createCore(wasm))
export function ledgerCore(): LedgerCore {
  // return instance
  throw new HttpError(503, 'core_unavailable', 'The ledger core is unavailable')
}
