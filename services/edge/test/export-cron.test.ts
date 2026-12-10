import { createScheduledController, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { sweepBatch, sweepDeletions } from '../src/account'
import { utcDay } from '../src/beancount-export'
import { exportScanBatch } from '../src/export-cron'
import worker, { UserLedger } from '../src/index'
import { Registry } from '../src/registry'
import { ledgerFor, login } from './client'

afterEach(() => { vi.restoreAllMocks() })

const tick = () => worker.scheduled(createScheduledController({ cron: '*/30 * * * *' }), env)

it('warms active ledgers in bounded pages and backs up an inactive ledger', async () => {
  const user = await login()
  const stub = ledgerFor(user.user_id)
  const alarm = () => runInDurableObject(stub, (_, ctx) => ctx.storage.getAlarm())
  await runInDurableObject(stub, (_, ctx) => ctx.storage.deleteAlarm())
  // These registry rows sort before the initialized account. Leave one user pending
  // deletion with an R2 failure so the scheduled pass has to skip that row.
  await env.REGISTRY.prepare(`WITH RECURSIVE n(i) AS (
    SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?
  ) INSERT INTO users(id) SELECT printf('000-cron-%03d', i) FROM n`).bind(exportScanBatch).run()
  await env.REGISTRY.prepare("INSERT INTO users(id,deleting) VALUES('000-deleting',1)").run()
  vi.spyOn(UserLedger.prototype, 'destroy').mockRejectedValue(new Error('R2 unavailable'))
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const queued = vi.spyOn(UserLedger.prototype, 'queueDailyExport').mockRejectedValueOnce(new Error('DO unavailable'))
  const registry = new Registry(env.REGISTRY)

  await tick()
  expect(queued).toHaveBeenCalledTimes(exportScanBatch)
  expect(errors).toHaveBeenCalledWith('Daily export fan-out could not reach ledgers', 1)
  expect(await registry.exportScanCursor()).toBe(`000-cron-${exportScanBatch}`)
  expect(await alarm()).toBeNull()

  await tick()
  expect(queued).toHaveBeenCalledTimes(exportScanBatch + 1)
  expect(await registry.exportScanCursor()).toBe('')
  expect(await runDurableObjectAlarm(stub)).toBe(true)
  const prefix = `users/${user.user_id}/exports/`
  expect(await env.BACKUPS.head(prefix + 'latest.beancount')).not.toBeNull()
  expect(await env.BACKUPS.head(prefix + 'daily/' + utcDay() + '.beancount')).not.toBeNull()

  await registry.advanceExportScan(`000-cron-${exportScanBatch}`)
  await tick()
  expect(await alarm()).toBeNull()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_000)
  await registry.advanceExportScan(`000-cron-${exportScanBatch}`)
  await tick()
  expect(await alarm()).not.toBeNull()
})

it('rotates failed deletion attempts behind untried accounts and logs overdue accounts', async () => {
  const user = await login()
  const started = Math.floor(Date.now() / 1000) - 86_401
  await env.REGISTRY.prepare(`WITH RECURSIVE n(i) AS (
    SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?
  ) INSERT INTO users(id,deleting,deletion_started_at) SELECT printf('000-delete-%03d', i), 1, ? FROM n`)
    .bind(sweepBatch, started).run()
  await env.REGISTRY.prepare('UPDATE users SET deleting=1, deletion_started_at=? WHERE id=?')
    .bind(started, user.user_id).run()
  const destroy = vi.spyOn(UserLedger.prototype, 'destroy')
  for (let i = 0; i < sweepBatch; i++) destroy.mockRejectedValueOnce(new Error('R2 unavailable'))
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  expect(await sweepDeletions(env)).toEqual({ completed: 0, failed: sweepBatch })
  expect(errors).toHaveBeenCalledWith('Accounts pending deletion for more than one day', sweepBatch + 1)
  const registry = new Registry(env.REGISTRY)
  expect(await registry.pendingDeletions(1)).toEqual([user.user_id])
  const attempted = await env.REGISTRY.prepare(`SELECT deletion_started_at, deletion_attempted_at FROM users
    WHERE id='000-delete-001'`).first()
  expect(attempted).toEqual({ deletion_started_at: started, deletion_attempted_at: expect.any(Number) })
  expect(await sweepDeletions(env)).toEqual({ completed: sweepBatch, failed: 0 })
  expect(await env.REGISTRY.prepare('SELECT 1 FROM users WHERE id=?').bind(user.user_id).first()).toBeNull()
})
