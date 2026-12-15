import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ResultAsync, ok, err, okAsync, errAsync } from '@valencets/resultkit'
import type { Result } from '@valencets/resultkit'
import { createPool, closePool, loadMigrations, getMigrationStatus } from '@valencets/db'
import type { DbConfig, DbPool, MigrationFile } from '@valencets/db'
import { generateSchemaSyncSql } from '@valencets/cms'
import type { CollectionConfig, ExistingTables, LocalizationConfig } from '@valencets/cms'

export const MigrateGenerateErrorCode = Object.freeze({
  PENDING_MIGRATIONS: 'PENDING_MIGRATIONS',
  DATABASE: 'DATABASE',
  INVALID_SCHEMA: 'INVALID_SCHEMA',
  WRITE_FAILED: 'WRITE_FAILED'
} as const)

export type MigrateGenerateErrorCode = typeof MigrateGenerateErrorCode[keyof typeof MigrateGenerateErrorCode]

export interface MigrateGenerateError {
  readonly code: MigrateGenerateErrorCode
  readonly message: string
}

export interface MigrateGenerateInput {
  readonly projectDir: string
  readonly db: DbConfig
  readonly collections: ReadonlyArray<CollectionConfig>
  readonly localization?: LocalizationConfig | undefined
  readonly name: string
}

export interface MigrateGenerateOutcome {
  /** The file written, or undefined when the database already matches. */
  readonly file: string | undefined
  /** Differences left for a person to decide (columns never dropped, types never guessed). */
  readonly notes: readonly string[]
}

/** `NNN-name.sql`, one past the highest version in the folder. */
export function migrationFileName (versions: readonly number[], name: string): string {
  const highest = versions.reduce((max, v) => Math.max(max, v), 0)
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return `${String(highest + 1).padStart(3, '0')}-${slug === '' ? 'schema' : slug}.sql`
}

function dbError (e: unknown): MigrateGenerateError {
  const message = e instanceof Error ? e.message : typeof e === 'object' && e !== null && 'message' in e ? String(e.message) : 'database error'
  return { code: MigrateGenerateErrorCode.DATABASE, message }
}

interface ColumnRow {
  readonly table_name: string
  readonly column_name: string
  readonly data_type: string
}

export function readExistingTables (pool: DbPool): ResultAsync<ExistingTables, MigrateGenerateError> {
  return ResultAsync.fromPromise(
    pool.sql<ColumnRow[]>`
      SELECT table_name, column_name, data_type FROM information_schema.columns
      WHERE table_schema = current_schema()`,
    dbError
  ).map((rows) => {
    const tables = new Map<string, Map<string, string>>()
    for (const row of rows) {
      const columns = tables.get(row.table_name) ?? new Map<string, string>()
      columns.set(row.column_name, row.data_type)
      tables.set(row.table_name, columns)
    }
    return tables
  })
}

function loadFiles (dir: string): ResultAsync<ReadonlyArray<MigrationFile>, MigrateGenerateError> {
  if (!existsSync(dir)) return okAsync([])
  return loadMigrations(dir).mapErr(dbError)
}

// The plan must start from the schema every migration file describes, or it
// would repeat what an unapplied file already does.
function checkNothingPending (pool: DbPool, files: ReadonlyArray<MigrationFile>): ResultAsync<void, MigrateGenerateError> {
  return getMigrationStatus(pool).mapErr(dbError).andThen((applied) => {
    const done = new Set(applied.map(a => a.version))
    const pending = files.filter(f => !done.has(f.version))
    if (pending.length === 0) return okAsync(undefined)
    return errAsync({
      code: MigrateGenerateErrorCode.PENDING_MIGRATIONS,
      message: `${pending.map(f => `${f.version}-${f.name}`).join(', ')} not applied yet; run "valence migrate" first, then generate again.`
    })
  })
}

function header (): string {
  return [
    `-- Written by valence migrate:generate on ${new Date().toISOString()} from valence.config.ts.`,
    '-- Review it, then run valence migrate. It never drops a column.',
    ''
  ].join('\n')
}

async function writeMigration (dir: string, fileName: string, sql: string): Promise<Result<string, MigrateGenerateError>> {
  const path = join(dir, fileName)
  const written = await ResultAsync.fromPromise(
    mkdir(dir, { recursive: true }).then(async () => await writeFile(path, `${header()}\n${sql}\n`, { flag: 'wx' })),
    (e): MigrateGenerateError => ({ code: MigrateGenerateErrorCode.WRITE_FAILED, message: e instanceof Error ? e.message : `could not write ${path}` })
  )
  return written.map(() => path)
}

async function planAndWrite (pool: DbPool, input: MigrateGenerateInput): Promise<Result<MigrateGenerateOutcome, MigrateGenerateError>> {
  const dir = join(input.projectDir, 'migrations')
  const state = await loadFiles(dir).andThen((files) =>
    checkNothingPending(pool, files).andThen(() => readExistingTables(pool)).map((tables) => ({ files, tables })))
  if (state.isErr()) return err(state.error)

  const plan = generateSchemaSyncSql(input.collections, state.value.tables, { defaultLocale: input.localization?.defaultLocale })
  if (plan.isErr()) return err({ code: MigrateGenerateErrorCode.INVALID_SCHEMA, message: plan.error.message })
  if (plan.value.sql === '') return ok({ file: undefined, notes: plan.value.notes })

  const fileName = migrationFileName(state.value.files.map(f => f.version), input.name)
  const written = await writeMigration(dir, fileName, plan.value.sql)
  return written.map((file) => ({ file, notes: plan.value.notes }))
}

/**
 * Compares the config's collections with the database's tables and writes
 * the migration that closes the gap into migrations/. Writes nothing when
 * they already match.
 */
export async function generateMigration (input: MigrateGenerateInput): Promise<Result<MigrateGenerateOutcome, MigrateGenerateError>> {
  const pool = createPool(input.db)
  const result = await planAndWrite(pool, input)
  await closePool(pool)
  return result
}
