import type { UserLedger } from './ledger-do'

export interface Bindings {
  REGISTRY: D1Database
  LEDGER: DurableObjectNamespace<UserLedger>
  BACKUPS: R2Bucket
  EMAIL: SendEmail
  APP_DOMAIN: string
  INGEST_DOMAIN: string
  APPLE_APP_ID: string
  MAIL_FROM: string
  JWT_SECRET: string
  RAW_EMAIL_KEY?: string
  RAW_EMAIL_PREVIOUS_KEYS?: string
}
