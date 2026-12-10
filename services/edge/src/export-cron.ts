import type { Bindings } from './env'
import { ledgerClient } from './ledger-client'
import { Registry } from './registry'

export const exportScanBatch = 100
export const exportScanBudgetMs = 15_000
const pagesPerTick = 4
const concurrency = 5

export async function queueDailyExports(env: Bindings) {
  const registry = new Registry(env.REGISTRY)
  const deadline = Date.now() + exportScanBudgetMs
  let after = await registry.exportScanCursor()
  for (let scanned = 0; scanned < pagesPerTick && Date.now() < deadline; scanned++) {
    const page = await registry.exportScanUsers(after, exportScanBatch + 1)
    const users = page.slice(0, exportScanBatch)
    let failed = 0
    const reasons = new Set<string>()
    for (let i = 0; i < users.length; i += concurrency) {
      const results = await Promise.allSettled(users.slice(i, i + concurrency).map(async user => {
        // Constructing the object runs its lazy migrations before the RPC can schedule an alarm.
        await ledgerClient(env.LEDGER.getByName(user)).queueDailyExport()
      }))
      for (const result of results) {
        if (result.status === 'rejected') {
          failed++
          reasons.add(result.reason instanceof Error ? result.reason.name : 'Unknown error')
        }
      }
    }
    if (failed) console.error('Daily export fan-out could not reach ledgers', failed, [...reasons])
    after = page.length > users.length ? users[users.length - 1] : ''
    await registry.advanceExportScan(after)
    if (!after) break
  }
}
