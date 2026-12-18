import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import supertest from 'supertest'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// #377: fields nested in row/tabs/collapsible get a column (the migration generator
// flattens layout fields) and must be writable and filterable like top-level fields.

const TEST_DB = 'valence_layout_fields_integration_test'

const pagesCollection = collection({
  slug: 'pages',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  timestamps: true,
  fields: [
    field.text({ name: 'title', required: true }),
    field.row({ name: 'meta', fields: [field.text({ name: 'subtitle' })] }),
    field.collapsible({ name: 'extra', fields: [field.text({ name: 'note' })] }),
    field.tabs({
      name: 'sections',
      tabs: [{ label: 'Details', fields: [field.text({ name: 'summary' })] }]
    })
  ]
})

let pool: DbPool
let app: TestApp
let request: supertest.Agent

beforeAll(async () => {
  const adminSql = createAdminSql()
  const existing = await adminSql`SELECT 1 FROM pg_database WHERE datname = ${TEST_DB}`
  if (existing.length > 0) {
    await adminSql`
      SELECT pg_terminate_backend(pid)
      FROM pg_stat_activity
      WHERE datname = ${TEST_DB} AND pid <> pg_backend_pid()
    `
    await adminSql.unsafe(`DROP DATABASE ${TEST_DB}`)
  }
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

describe('fields inside layout fields (#377)', () => {
  it('writes fields nested in row, collapsible and tabs through the REST API', async () => {
    const res = await request
      .post('/api/pages')
      .set('Content-Type', 'application/json')
      .send({ title: 'Home', subtitle: 'Hi', note: 'n', summary: 's' })

    expect(res.body.error).toBeUndefined()
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({ title: 'Home', subtitle: 'Hi', note: 'n', summary: 's' })
  })

  it('writes nested fields through the Local API', async () => {
    const result = await app.cms.api.create({ collection: 'pages', data: { title: 'Local', subtitle: 'Sub' } })

    expect(result.isOk()).toBe(true)
    expect(result.isOk() && result.value.subtitle).toBe('Sub')
  })

  it('filters on a nested field', async () => {
    await pool.sql`INSERT INTO "pages" ("title", "subtitle") VALUES ('A', 'Hi'), ('B', 'Bye')`

    const res = await request.get('/api/pages?subtitle=Hi')

    expect(res.status).toBe(200)
    expect(res.body.docs).toHaveLength(1)
    expect(res.body.docs[0].title).toBe('A')
  })
})
