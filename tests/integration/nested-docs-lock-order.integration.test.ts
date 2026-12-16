import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import supertest from 'supertest'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import type { CmsConfig, HookArgs, HookData } from '@valencets/cms'
import { nestedDocsPlugin } from '@valencets/plugin-nested-docs'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// The plugin's tree lock must be taken before the user's beforeChange hooks. A user hook that
// writes the parent row through args.db holds that row's lock; if it then waited for the tree
// lock while a rename of the parent held the tree lock and waited for the row, Postgres would
// break the deadlock by failing one of the two writes (Quinn's probe: 5 of 5 pairs, one 400).

const TEST_DB = 'valence_nested_docs_lock_order_integration_test'

async function touchParent (args: HookArgs): Promise<HookData | undefined> {
  const parent = args.data.parent
  if (args.db === undefined || typeof parent !== 'string' || parent === '') return undefined
  const written = await args.db.update('pages', parent, { note: 'touched' })
  if (written.isErr()) return Promise.reject(new Error(written.error.message))
  // Hold the row lock long enough for the concurrent rename to start
  await new Promise(resolve => setTimeout(resolve, 150))
  return undefined
}

const base: CmsConfig = {
  db: { host: '127.0.0.1', port: 5432, database: 'unused', username: 'u', password: 'p' },
  secret: 'test-secret',
  collections: [collection({
    slug: 'pages',
    access: { read: () => true, create: () => true, update: () => true, delete: () => true },
    timestamps: true,
    hooks: { beforeChange: [touchParent] },
    fields: [field.text({ name: 'title', required: true }), field.text({ name: 'note' })]
  })]
}
const pages = nestedDocsPlugin({ collections: ['pages'] })(base).collections[0]!

let pool: DbPool
let app: TestApp
let request: supertest.Agent

async function dropTestDb (): Promise<void> {
  const adminSql = createAdminSql()
  await adminSql`
    SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = ${TEST_DB} AND pid <> pg_backend_pid()
  `
  await adminSql.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`)
  await adminSql.end()
}

beforeAll(async () => {
  await dropTestDb()
  const adminSql = createAdminSql()
  await adminSql.unsafe(`CREATE DATABASE ${TEST_DB}`)
  await adminSql.end()

  pool = createPool(getTestDbConfig(TEST_DB))
  await pool.sql.unsafe('CREATE EXTENSION IF NOT EXISTS "pgcrypto";')
  await pool.sql.unsafe(generateCreateTableSql(pages))
  app = await startTestApp({ pool, collections: [pages], requireAuth: false })
  request = supertest.agent(app.server)
}, DB_HOOK_TIMEOUT_MS)

afterAll(async () => {
  await app.close()
  await closePool(pool)
  await dropTestDb()
}, DB_HOOK_TIMEOUT_MS)

describe('nested-docs lock order with a user beforeChange hook that writes', () => {
  it('a child edit and a parent rename at once both succeed', async () => {
    const parent = (await request.post('/api/pages').send({ title: 'P' })).body as { id: string }
    const child = (await request.post('/api/pages').send({ title: 'C', parent: parent.id })).body as { id: string }
    const results: string[] = []
    for (let round = 0; round < 5; round++) {
      const [childEdit, parentRename] = await Promise.all([
        request.patch(`/api/pages/${child.id}`).send({ title: `C${round}`, parent: parent.id }),
        new Promise(resolve => setTimeout(resolve, 50))
          .then(() => request.patch(`/api/pages/${parent.id}`).send({ title: `P${round}` }))
      ])
      results.push([childEdit, parentRename].map(r => r.status === 200 ? '200' : `${r.status} ${String(r.body.error)}`).join(' '))
    }
    expect(results).toEqual(Array(5).fill('200 200'))

    const stored = await request.get(`/api/pages/${child.id}`)
    expect(stored.body.breadcrumbs).toEqual([
      { id: parent.id, label: 'P4' },
      { id: child.id, label: 'C4' }
    ])
  }, 60_000)
})
