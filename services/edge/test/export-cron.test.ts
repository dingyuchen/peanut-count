import { createScheduledController, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import { sweepBatch, sweepDeletions } from '../src/account'
import { utcDay } from '../src/beancount-export'
import { exportScanBatch, exportScanBudgetMs } from '../src/export-cron'
import worker, { UserLedger } from '../src/index'
import { Registry } from '../src/registry'
import { ledgerFor, login } from './client'

afterEach(() => { vi.restoreAllMocks() })

const tick = () => worker.scheduled(createScheduledController({ cron: '*/30 * * * *' }), env)

it('warms multiple pages per tick and resumes from the last page after the time budget', async () => {
  const user = await login()
  const stub = ledgerFor(user.user_id)
  const alarm = () => runInDurableObject(stub, (_, ctx) => ctx.storage.getAlarm())
  await runInDurableObject(stub, (_, ctx) => ctx.storage.deleteAlarm())
  // These registry rows sort before the initialized account. Leave one user pending
  // deletion with an R2 failure so the scheduled pass has to skip that row.
  await env.REGISTRY.prepare(`WITH RECURSIVE n(i) AS (
    SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?
  ) INSERT INTO users(id) SELECT printf('000-cron-%03d', i) FROM n`).bind(2 * exportScanBatch).run()
  await env.REGISTRY.prepare("INSERT INTO users(id,deleting) VALUES('000-deleting',1)").run()
  vi.spyOn(UserLedger.prototype, 'destroy').mockRejectedValue(new Error('R2 unavailable'))
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const queued = vi.spyOn(UserLedger.prototype, 'queueDailyExport').mockRejectedValueOnce(new TypeError('DO unavailable'))
  const registry = new Registry(env.REGISTRY)
  const time = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(time)
  const exportScanUsers = Registry.prototype.exportScanUsers
  const page = vi.spyOn(Registry.prototype, 'exportScanUsers').mockImplementation(function (this: Registry, after, limit) {
    if (after === `000-cron-${exportScanBatch}`) clock.mockReturnValue(time + exportScanBudgetMs)
    return exportScanUsers.call(this, after, limit)
  })
  const last = `000-cron-${2 * exportScanBatch}`

  await tick()
  expect(queued).toHaveBeenCalledTimes(2 * exportScanBatch)
  expect(page).toHaveBeenCalledTimes(2)
  expect(errors).toHaveBeenCalledWith('Daily export fan-out could not reach ledgers', 1, ['TypeError'])
  expect(await registry.exportScanCursor()).toBe(last)
  expect(await alarm()).toBeNull()

  page.mockRestore()
  clock.mockRestore()
  await tick()
  expect(queued).toHaveBeenCalledTimes(2 * exportScanBatch + 1)
  expect(await registry.exportScanCursor()).toBe('')
  expect(await runDurableObjectAlarm(stub)).toBe(true)
  const prefix = `users/${user.user_id}/exports/`
  expect(await env.BACKUPS.head(prefix + 'latest.beancount')).not.toBeNull()
  expect(await env.BACKUPS.head(prefix + 'daily/' + utcDay() + '.beancount')).not.toBeNull()

  await registry.advanceExportScan(last)
  await tick()
  expect(await alarm()).toBeNull()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86_400_000)
  await registry.advanceExportScan(last)
  await tick()
  expect(await alarm()).not.toBeNull()
})

it('logs a scheduled job failure and rejects after the other job finishes', async () => {
  const user = await login()
  await env.REGISTRY.prepare('UPDATE users SET deleting=1 WHERE id=?').bind(user.user_id).run()
  const error = new TypeError('Registry unavailable for export scan')
  vi.spyOn(Registry.prototype, 'exportScanCursor').mockRejectedValueOnce(error)
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})

  await expect(tick()).rejects.toThrow(error)
  expect(errors).toHaveBeenCalledWith('Scheduled job failed', 'daily export fan-out', 'TypeError')
  expect(await env.REGISTRY.prepare('SELECT 1 FROM users WHERE id=?').bind(user.user_id).first()).toBeNull()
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
