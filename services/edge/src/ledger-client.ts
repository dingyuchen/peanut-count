import type { UserLedger } from './ledger-do'

// Cloudflare's recursive Rpc.Serializable type cannot expand an arbitrary JSON op body.
// These RPCs transport plain data; derive their promise results from the actual methods.
type LedgerMethods = Pick<UserLedger, 'init' | 'pull' | 'push' | 'exportBeancount' | 'conditionalExport' | 'queueDailyExport' | 'destroy'
  | 'ingestEmail' | 'inbox' | 'resolveEmail' | 'dismissEmail' | 'reparseEmail'
  | 'emailSettings' | 'setAutoMerge' | 'replaceAccountHints' | 'replaceCategoryRules' | 'activity'>
type RemoteLedger = { [K in keyof LedgerMethods]: (...args: Parameters<LedgerMethods[K]>) => Promise<Awaited<ReturnType<LedgerMethods[K]>>> }
export function ledgerClient(stub: DurableObjectStub<UserLedger>) {
  return stub as unknown as RemoteLedger
}
