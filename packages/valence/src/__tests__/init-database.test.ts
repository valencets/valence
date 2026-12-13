import { describe, it, expect, vi, beforeEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { okAsync } from '@valencets/resultkit'
import { run } from '../cli.js'

vi.mock('node:fs/promises', () => ({
  writeFile: vi.fn(async () => {}),
  mkdir: vi.fn(async () => undefined)
}))

vi.mock('node:child_process', () => ({
  execSync: vi.fn(() => Buffer.from('')),
  execFileSync: vi.fn(() => Buffer.from(''))
}))

const statements: Array<{ database: string, sql: string }> = []

vi.mock('@valencets/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@valencets/db')>()
  const fakePool = (config: { database: string }) => ({
    sql: Object.assign(
      async () => [],
      {
        unsafe: async (sql: string) => { statements.push({ database: config.database, sql }); return [] },
        begin: async () => []
      }
    )
  })
  return {
    ...actual,
    createPool: vi.fn(fakePool),
    closePool: vi.fn(() => okAsync(undefined))
  }
})

describe('init database creation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    statements.length = 0
  })

  it('never shells out to createdb (Docker-only Postgres has no client tools)', async () => {
    await run(['init', 'db-app', '-y', '--no-install', '--no-git', '--no-migrate'])
    const files = vi.mocked(execFileSync).mock.calls.map(c => String(c[0]))
    expect(files).not.toContain('createdb')
  })

  it('creates the project database and its _dev sibling over SQL', async () => {
    await run(['init', 'db-app', '-y', '--no-install', '--no-git', '--no-migrate'])
    const creates = statements.filter(s => s.sql.startsWith('CREATE DATABASE'))
    expect(creates.map(s => s.sql)).toEqual(['CREATE DATABASE "db_app"', 'CREATE DATABASE "db_app_dev"'])
    expect(creates.every(s => s.database === 'postgres')).toBe(true)
  })
})

describe('init seed data', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    statements.length = 0
  })

  it('puts the welcome post in the _dev database too, which is the one valence dev shows', async () => {
    await run(['init', 'seed-app', '-y', '--no-install', '--no-git'])
    const seeded = statements.filter(s => s.sql.startsWith('INSERT INTO "posts"')).map(s => s.database)
    expect(seeded).toContain('seed_app_dev')
    expect(seeded).toContain('seed_app')
  })
})
