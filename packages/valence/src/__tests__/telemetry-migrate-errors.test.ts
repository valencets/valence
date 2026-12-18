import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { okAsync, errAsync } from '@valencets/resultkit'
import { run } from '../cli.js'

// `valence migrate` runs the telemetry package's migrations first. Their load
// and run errors were dropped, so analytics tables could be missing with no
// word about it while the command reported success.

const telemetryFails = { load: false, run: false }
const telemetryMigration = { name: '001_telemetry', up: 'SELECT 1', down: 'SELECT 1' }

vi.mock('@valencets/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@valencets/db')>()
  const unsafe = async (): Promise<unknown[]> => []
  return {
    ...actual,
    createPool: vi.fn(() => ({ sql: Object.assign(async () => [], { unsafe, begin: async () => [] }) })),
    closePool: vi.fn(() => okAsync(undefined)),
    loadMigrations: vi.fn((dir: string) => {
      if (!dir.includes(join('@valencets', 'telemetry'))) return okAsync([])
      return telemetryFails.load
        ? errAsync({ code: 'MIGRATION_FAILED', message: 'cannot read telemetry migrations' })
        : okAsync([telemetryMigration])
    }),
    runMigrations: vi.fn((_pool: unknown, migrations: ReadonlyArray<{ name: string }>) => {
      const isTelemetry = migrations.some(m => m.name === telemetryMigration.name)
      return isTelemetry && telemetryFails.run
        ? errAsync({ code: 'MIGRATION_FAILED', message: 'relation "sessions" already exists' })
        : okAsync(migrations.length)
    })
  }
})

const keys = ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD', 'DB_NAME_DEV'] as const
const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]))
let projectDir = ''
let lines: string[] = []

beforeEach(() => {
  telemetryFails.load = false
  telemetryFails.run = false
  projectDir = mkdtempSync(join(tmpdir(), 'valence-tm-'))
  mkdirSync(join(projectDir, 'migrations'))
  mkdirSync(join(projectDir, 'node_modules', '@valencets', 'telemetry', 'migrations'), { recursive: true })
  vi.spyOn(process, 'cwd').mockReturnValue(projectDir)
  Object.assign(process.env, { DB_HOST: '127.0.0.1', DB_PORT: '1', DB_NAME: 'shop', DB_USER: 'u', DB_PASSWORD: 'p' })
  lines = []
  const capture = (...args: unknown[]): void => { lines.push(args.map(String).join(' ')) }
  vi.spyOn(console, 'log').mockImplementation(capture)
  vi.spyOn(console, 'error').mockImplementation(capture)
})

afterEach(() => {
  for (const k of keys) {
    if (saved[k] === undefined) Reflect.deleteProperty(process.env, k)
    else process.env[k] = saved[k]
  }
  vi.restoreAllMocks()
  rmSync(projectDir, { recursive: true, force: true })
})

describe('valence migrate — telemetry migrations', () => {
  it('reports applied telemetry migrations', async () => {
    await run(['migrate'])
    expect(lines.join('\n')).toContain('Applied 1 telemetry migration(s).')
  })

  it('logs a telemetry migration that fails to run', async () => {
    telemetryFails.run = true
    await run(['migrate'])
    expect(lines.join('\n')).toContain('relation "sessions" already exists')
  })

  it('logs telemetry migrations that cannot be loaded', async () => {
    telemetryFails.load = true
    await run(['migrate'])
    expect(lines.join('\n')).toContain('cannot read telemetry migrations')
  })
})
