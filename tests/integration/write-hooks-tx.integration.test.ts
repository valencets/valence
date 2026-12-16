import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import supertest from 'supertest'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import type { HookArgs, HookData } from '@valencets/cms'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// The change hooks run inside the write's transaction: a failing afterChange must undo the
// write and whatever the hook wrote through args.db, and args.db.lock must let hooks that read
// and then decide (a tree move) take turns per collection.

const TEST_DB = 'valence_write_hooks_tx_integration_test'

const open = { read: () => true, create: () => true, update: () => true, delete: () => true }

// The hook writes a note through args.db, then refuses a title of "fail"
async function noteThenMaybeFail (args: HookArgs): Promise<HookData | undefined> {
  const db = args.db
  if (db === undefined || args.id === undefined) return undefined
  const written = await db.update('notes', args.id, { note: 'written by the hook' })
  if (written.isErr()) return Promise.reject(new Error(written.error.message))
  if (args.data.title === 'fail') return Promise.reject(new Error('afterChange refused'))
  return undefined
}

const notes = collection({
  slug: 'notes',
  access: open,
  fields: [field.text({ name: 'title', required: true }), field.text({ name: 'note' })],
  hooks: { afterChange: [noteThenMaybeFail] }
})

let active = 0
let maxActive = 0

async function lockThenWork (args: HookArgs): Promise<HookData | undefined> {
  const db = args.db
  if (db === undefined) return Promise.reject(new Error('no args.db'))
  const locked = await db.lock('jobs')
  if (locked.isErr()) return Promise.reject(new Error(locked.error.message))
  active++
  maxActive = Math.max(maxActive, active)
  await new Promise(resolve => setTimeout(resolve, 150))
  active--
  return undefined
}

const jobs = collection({
  slug: 'jobs',
  access: open,
  fields: [field.text({ name: 'title', required: true })],
  hooks: { beforeChange: [lockThenWork] }
})

let pool: DbPool
let app: TestApp
let request: supertest.Agent

beforeAll(async () => {
  const adminSql = createAdminSql()
  await adminSql`
    SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = ${TEST_DB} AND pid <> pg_backend_pid()
  `
  await adminSql.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`)
  await adminSql.unsafe(`CREATE DATABASE ${TEST_DB}`)
  await adminSql.end()

  pool = createPool(getTestDbConfig(TEST_DB))
  await pool.sql.unsafe('CREATE EXTENSION IF NOT EXISTS "pgcrypto";')
  await pool.sql.unsafe(generateCreateTableSql(notes))
  await pool.sql.unsafe(generateCreateTableSql(jobs))

  app = await startTestApp({ pool, collections: [notes, jobs], requireAuth: false })
  request = supertest.agent(app.server)
}, DB_HOOK_TIMEOUT_MS)

afterAll(async () => {
  await app.close()
  await closePool(pool)
  const adminSql = createAdminSql()
  await adminSql`
    SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = ${TEST_DB} AND pid <> pg_backend_pid()
  `
  await adminSql.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`)
  await adminSql.end()
}, DB_HOOK_TIMEOUT_MS)

beforeEach(async () => {
  await pool.sql.unsafe('DELETE FROM "notes"')
})

describe('a failing afterChange hook rolls the write back', () => {
  it('a create leaves no row', async () => {
    const res = await request.post('/api/notes').send({ title: 'fail' })
    expect(res.status).toBe(400)
    expect(res.body.error).toContain('afterChange refused')
    const rows = await pool.sql.unsafe('SELECT id FROM "notes"')
    expect(rows).toHaveLength(0)
  })

  it('an update keeps the stored row, including what the hook wrote through args.db', async () => {
    const made = await request.post('/api/notes').send({ title: 'kept' })
    expect(made.status).toBe(201)
    await pool.sql.unsafe('UPDATE "notes" SET note = NULL WHERE id = $1', [made.body.id])
    const res = await request.patch(`/api/notes/${made.body.id}`).send({ title: 'fail' })
    expect(res.status).toBe(400)
    const rows = await pool.sql.unsafe('SELECT title, note FROM "notes" WHERE id = $1', [made.body.id])
    expect(rows[0]?.title).toBe('kept')
    expect(rows[0]?.note).toBeNull()
  })
})

describe('args.db.lock', () => {
  it('holds a per-collection lock until the write commits, so concurrent writes take turns', async () => {
    maxActive = 0
    const results = await Promise.all([1, 2, 3].map(n => request.post('/api/jobs').send({ title: `job ${n}` })))
    expect(results.map(r => r.status)).toEqual([201, 201, 201])
    expect(maxActive).toBe(1)
  })
})
