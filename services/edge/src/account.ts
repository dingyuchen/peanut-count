import type { Bindings } from './env'
import { ledgerClient } from './ledger-client'
import { Registry } from './registry'

// Every step is idempotent, so a deletion that fails part-way is finished by a retried DELETE /v1/me
// (refresh keeps working for a deleting user) or by the scheduled sweeper.
export async function deleteAccount(env: Bindings, user: string) {
  const registry = new Registry(env.REGISTRY)
  await registry.beginDeletion(user)
  await ledgerClient(env.LEDGER.getByName(user)).destroy()
  await registry.deleteUser(user)
}

export const sweepBatch = 25
export async function sweepDeletions(env: Bindings) {
  const registry = new Registry(env.REGISTRY)
  const overdue = await registry.overdueDeletionCount()
  if (overdue) console.error('Accounts pending deletion for more than one day', overdue)
  const users = await registry.pendingDeletions(sweepBatch)
  const results = await Promise.allSettled(users.map(user => deleteAccount(env, user)))
  const failed = results.filter(result => result.status === 'rejected').length
  if (failed) console.error('Account deletion sweep left accounts pending', failed)
  return { completed: users.length - failed, failed }
}
