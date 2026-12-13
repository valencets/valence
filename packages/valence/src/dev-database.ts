import type { DbConfig, DbError, DbPool } from '@valencets/db'
import { ResultAsync } from '@valencets/resultkit'
import { log } from './cli-utils.js'

interface PoolFactory {
  readonly createPool: (config: DbConfig) => DbPool
  readonly closePool: (pool: DbPool) => ResultAsync<void, DbError>
}

export function toDevDbConfig (config: DbConfig): DbConfig {
  const suffix = '_dev'
  if (config.database.endsWith(suffix)) {
    return config
  }
  return { ...config, database: config.database + suffix }
}

export const EnsureDatabaseStatus = Object.freeze({
  CREATED: 'created',
  EXISTS: 'exists',
  FAILED: 'failed'
} as const)

export type EnsureDatabaseStatus = typeof EnsureDatabaseStatus[keyof typeof EnsureDatabaseStatus]

export interface EnsureDatabaseOutcome {
  readonly status: EnsureDatabaseStatus
  readonly message: string
}

// Postgres SQLSTATE for duplicate_database.
const DUPLICATE_DATABASE = '42P04'

function quoteIdentifier (name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function describeFailure (cause: unknown): { code: string, message: string } {
  const code = String(Reflect.get(Object(cause), 'code') ?? '')
  const message = String(Reflect.get(Object(cause), 'message') ?? '')
  return { code, message: message !== '' ? message : (code !== '' ? code : 'unknown error') }
}

/**
 * Creates `config.database` through the `postgres` maintenance database.
 * Plain SQL instead of the `createdb` binary: Postgres in Docker leaves
 * no client tools on the host, and init used to fail there.
 */
export async function ensureDatabase (config: DbConfig, deps: PoolFactory): Promise<EnsureDatabaseOutcome> {
  const maintenancePool = deps.createPool({ ...config, database: 'postgres' })
  const result = await ResultAsync.fromPromise(
    maintenancePool.sql.unsafe(`CREATE DATABASE ${quoteIdentifier(config.database)}`),
    describeFailure
  )
  await deps.closePool(maintenancePool)

  if (result.isOk()) return { status: EnsureDatabaseStatus.CREATED, message: `created "${config.database}"` }
  if (result.error.code === DUPLICATE_DATABASE) return { status: EnsureDatabaseStatus.EXISTS, message: `"${config.database}" already exists` }
  return { status: EnsureDatabaseStatus.FAILED, message: result.error.message }
}

export async function ensureDevDatabase (config: DbConfig, deps: PoolFactory): Promise<void> {
  const devDbName = toDevDbConfig(config).database
  log(`Ensuring dev database "${devDbName}" exists...`)
  const outcome = await ensureDatabase(toDevDbConfig(config), deps)
  if (outcome.status === EnsureDatabaseStatus.FAILED) {
    log(`Warning: could not create "${devDbName}": ${outcome.message}`)
  }
}
