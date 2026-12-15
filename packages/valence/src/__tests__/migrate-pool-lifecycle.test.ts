import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { okAsync, errAsync } from '@valencets/resultkit'
import { run } from '../cli.js'

// Like postgres.js after sql.end(): a closed pool rejects every query.
const pools: Array<{ closed: boolean }> = []
const migrationFiles: Array<{ name: string, up: string, down: string }> = []
const loadFails = { value: false }

vi.mock('@valencets/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@valencets/db')>()
  const fakePool = () => {
    const state = { closed: false }
    pools.push(state)
    const unsafe = async (text: string) => {
      if (state.closed) return Promise.reject(new Error('write CONNECTION_ENDED'))
      if (text.includes('information_schema.tables')) return [{ table_name: 'posts' }]
      if (text.includes('information_schema.columns')) return [{ column_name: 'id' }, { column_name: 'createdAt' }]
      return []
    }
    return { sql: Object.assign(async () => [], { unsafe, begin: async () => [] }), state }
  }
  return {
    ...actual,
    createPool: vi.fn(fakePool),
    closePool: vi.fn((pool: { state: { closed: boolean } }) => { pool.state.closed = true; return okAsync(undefined) }),
    loadMigrations: vi.fn(() => loadFails.value
      ? errAsync({ code: 'MIGRATION_FAILED', message: 'cannot read migrations' })
      : okAsync(migrationFiles)),
    runMigrations: vi.fn(() => okAsync(migrationFiles.length))
  }
})

const keys = ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD', 'DB_NAME_DEV'] as const
const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]))
let projectDir = ''
let lines: string[] = []

beforeEach(() => {
  pools.length = 0
  migrationFiles.length = 0
  loadFails.value = false
  projectDir = mkdtempSync(join(tmpdir(), 'valence-migrate-'))
  mkdirSync(join(projectDir, 'migrations'))
  vi.spyOn(process, 'cwd').mockReturnValue(projectDir)
  Object.assign(process.env, { DB_HOST: '127.0.0.1', DB_PORT: '1', DB_NAME: 'shop', DB_USER: 'u', DB_PASSWORD: 'p' })
  lines = []
  vi.spyOn(console, 'log').mockImplementation((msg?: string) => { lines.push(String(msg ?? '')) })
})

afterEach(() => {
  for (const k of keys) {
    if (saved[k] === undefined) Reflect.deleteProperty(process.env, k)
    else process.env[k] = saved[k]
  }
  vi.restoreAllMocks()
  rmSync(projectDir, { recursive: true, force: true })
})

describe('valence migrate pool lifecycle', () => {
  it('runs the column naming check while the pool is still open', async () => {
    migrationFiles.push({ name: '001_init', up: 'SELECT 1', down: 'SELECT 1' })
    await run(['migrate'])
    expect(lines.join('\n')).toContain('Table "posts" has "createdAt"')
  })

  // An open pool keeps idle connections, and with them the CLI process, alive.
  it('closes the pool when there are no migrations to run', async () => {
    await run(['migrate'])
    expect(pools.length).toBe(1)
    expect(pools.every(p => p.closed)).toBe(true)
  })

  it('closes the pool when the migrations cannot be loaded', async () => {
    loadFails.value = true
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as (code?: number) => never)
    await run(['migrate'])
    expect(lines.join('\n')).toContain('cannot read migrations')
    expect(pools.every(p => p.closed)).toBe(true)
  })
})
