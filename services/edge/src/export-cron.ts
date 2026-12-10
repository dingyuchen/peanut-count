import type { Bindings } from './env'
import { ledgerClient } from './ledger-client'
import { Registry } from './registry'

export const exportScanBatch = 100
const concurrency = 5

export async function queueDailyExports(env: Bindings) {
  const registry = new Registry(env.REGISTRY)
  const page = await registry.exportScanUsers(await registry.exportScanCursor(), exportScanBatch + 1)
  const users = page.slice(0, exportScanBatch)
  let failed = 0
  for (let i = 0; i < users.length; i += concurrency) {
    const results = await Promise.allSettled(users.slice(i, i + concurrency).map(async user => {
      // Constructing the object runs its lazy migrations before the RPC can schedule an alarm.
      await ledgerClient(env.LEDGER.getByName(user)).queueDailyExport()
    }))
    failed += results.filter(result => result.status === 'rejected').length
  }
  if (failed) console.error('Daily export fan-out could not reach ledgers', failed)
  await registry.advanceExportScan(page.length > users.length ? users[users.length - 1] : '')
}
