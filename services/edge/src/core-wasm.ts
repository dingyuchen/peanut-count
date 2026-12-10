import { createCore } from '@peanut/core-wasm'
import wasm from '@peanut/core-wasm/peanut_core.wasm'
import type { LedgerCore } from './core'
import { errorCode } from './http'

// Ledger rule failures keep their code. Anything else (a WASM trap, a host exception) becomes `internal` and
// calls onFault: after a trap the module's heap may be inconsistent, so the instance must not be reused.
export function wrapCore(core: { call<T>(fn: string, input: unknown): T }, onFault: () => void = () => {}): LedgerCore {
  function call<T>(fn: string, input: unknown): T {
    try {
      return core.call<T>(fn, input)
    } catch (err) {
      const code = errorCode(err)
      if (code !== undefined && code !== 'internal') throw err
      onFault()
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { code: 'internal' })
    }
  }
  return {
    version: () => call('version', null),
    apply: (ops, op, match) => call('ledger.apply', match ? { ops, op, match } : { ops, op }),
    check: ops => call('ledger.check', { ops }),
    export: ops => call('ledger.export', { ops }),
    stateSummary: ops => call('ledger.state_summary', { ops }),
    fingerprint: email => call('email.fingerprint', email),
    parseEmail: (email, lookups) => call('email.parse', { email, lookups }),
  }
}

// Instantiated on first use, so Worker requests that never touch a ledger skip the WASM start-up cost,
// and discarded after an internal failure so the next call gets a fresh instance.
let instance: LedgerCore | undefined
export function ledgerCore(): LedgerCore {
  return instance ??= wrapCore(createCore(wasm), () => { instance = undefined })
}
