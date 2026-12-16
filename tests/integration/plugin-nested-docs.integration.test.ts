import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import supertest from 'supertest'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import type { CmsConfig } from '@valencets/cms'
import { nestedDocsPlugin } from '@valencets/plugin-nested-docs'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// plugin-nested-docs keeps each page's breadcrumb trail (root first, the page last) in a JSONB
// column from a collection afterChange hook, which used to never run.

const TEST_DB = 'valence_plugin_nested_docs_integration_test'

const base: CmsConfig = {
  db: { host: '127.0.0.1', port: 5432, database: 'unused', username: 'u', password: 'p' },
  secret: 'test-secret',
  collections: [collection({
    slug: 'pages',
    access: { read: () => true, create: () => true, update: () => true, delete: () => true },
    timestamps: true,
    fields: [field.text({ name: 'title', required: true })]
  })]
}
const pagesCollection = nestedDocsPlugin({ collections: ['pages'] })(base).collections[0]!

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
  await pool.sql.unsafe(generateCreateTableSql(pagesCollection))

  app = await startTestApp({ pool, collections: [pagesCollection] })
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
  await pool.sql.unsafe('DELETE FROM "pages"')
})

async function create (title: string, parent?: string): Promise<{ id: string, breadcrumbs: unknown }> {
  const res = await request.post('/api/pages').set('Content-Type', 'application/json')
    .send(parent === undefined ? { title } : { title, parent })
  expect(res.body.error).toBeUndefined()
  expect(res.status).toBe(201)
  return res.body
}

async function storedTrail (id: string): Promise<unknown> {
  const rows = await pool.sql.unsafe('SELECT breadcrumbs FROM "pages" WHERE id = $1', [id])
  return rows[0]?.breadcrumbs
}

describe('plugin-nested-docs breadcrumbs in real Postgres', () => {
  it('stores and returns the trail of a new page and its children', async () => {
    const home = await create('Home')
    const docs = await create('Docs', home.id)
    const install = await create('Install', docs.id)
    expect(home.breadcrumbs).toEqual([{ id: home.id, label: 'Home' }])
    expect(install.breadcrumbs).toEqual([
      { id: home.id, label: 'Home' },
      { id: docs.id, label: 'Docs' },
      { id: install.id, label: 'Install' }
    ])
    expect(await storedTrail(install.id)).toEqual(install.breadcrumbs)
  })

  it('renaming a page rewrites the stored trails below it', async () => {
    const home = await create('Home')
    const docs = await create('Docs', home.id)
    const install = await create('Install', docs.id)
    const res = await request.patch(`/api/pages/${docs.id}`).set('Content-Type', 'application/json').send({ title: 'Guide' })
    expect(res.body.error).toBeUndefined()
    expect(res.status).toBe(200)
    expect(await storedTrail(install.id)).toEqual([
      { id: home.id, label: 'Home' },
      { id: docs.id, label: 'Guide' },
      { id: install.id, label: 'Install' }
    ])
  })

  it('refuses a move that makes a page its own ancestor and keeps the old parent', async () => {
    const home = await create('Home')
    const docs = await create('Docs', home.id)
    const res = await request.patch(`/api/pages/${home.id}`).set('Content-Type', 'application/json').send({ parent: docs.id })
    expect(res.status).toBeGreaterThanOrEqual(400)
    const rows = await pool.sql.unsafe('SELECT parent FROM "pages" WHERE id = $1', [home.id])
    expect(rows[0]?.parent).toBeNull()
  })

  it('two opposite moves at once never save a parent loop', async () => {
    for (let k = 0; k < 10; k++) {
      const a = await create(`A${k}`)
      const b = await create(`B${k}`)
      const [ra, rb] = await Promise.all([
        request.patch(`/api/pages/${a.id}`).set('Content-Type', 'application/json').send({ parent: b.id }),
        request.patch(`/api/pages/${b.id}`).set('Content-Type', 'application/json').send({ parent: a.id })
      ])
      expect([ra.status, rb.status].sort()).toEqual([200, 400])
      const rows = await pool.sql.unsafe('SELECT id, parent FROM "pages" WHERE id IN ($1, $2)', [a.id, b.id])
      const parents = rows.filter(r => r.parent !== null)
      expect(parents).toHaveLength(1)
    }
  }, 60_000)
})
