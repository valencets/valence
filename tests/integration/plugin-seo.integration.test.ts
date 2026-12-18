import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import supertest from 'supertest'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import type { CmsConfig } from '@valencets/cms'
import { seoPlugin } from '@valencets/plugin-seo'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// plugin-seo's auto-title is a collection beforeChange hook. It used to write a "seo.metaTitle"
// key and never run; now it fills the seo group's metaTitle in the JSONB column.

const TEST_DB = 'valence_plugin_seo_integration_test'

const base: CmsConfig = {
  db: { host: '127.0.0.1', port: 5432, database: 'unused', username: 'u', password: 'p' },
  secret: 'test-secret',
  collections: [collection({
    slug: 'posts',
    access: { read: () => true, create: () => true, update: () => true, delete: () => true },
    timestamps: true,
    fields: [field.text({ name: 'title', required: true })]
  })]
}
const postsCollection = seoPlugin({ collections: ['posts'], titleField: 'title', defaults: { metaTitleSuffix: ' | Site' } })(base).collections[0]!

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
  await pool.sql.unsafe(generateCreateTableSql(postsCollection))

  app = await startTestApp({ pool, collections: [postsCollection] })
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
  await pool.sql.unsafe('DELETE FROM "posts"')
})

async function storedSeo (id: string): Promise<unknown> {
  const rows = await pool.sql.unsafe('SELECT seo FROM "posts" WHERE id = $1', [id])
  return rows[0]?.seo
}

describe('plugin-seo auto-title in real Postgres', () => {
  it('creating a post stores a metaTitle made from its title', async () => {
    const res = await request.post('/api/posts').set('Content-Type', 'application/json').send({ title: 'Hello' })
    expect(res.body.error).toBeUndefined()
    expect(res.status).toBe(201)
    expect(res.body.seo).toEqual({ metaTitle: 'Hello | Site' })
    expect(await storedSeo(res.body.id)).toEqual({ metaTitle: 'Hello | Site' })
  })

  it('keeps the rest of a sent seo group and fills only the missing metaTitle', async () => {
    const res = await request.post('/api/posts').set('Content-Type', 'application/json')
      .send({ title: 'Hello', seo: { metaDescription: 'About' } })
    expect(res.status).toBe(201)
    expect(await storedSeo(res.body.id)).toEqual({ metaTitle: 'Hello | Site', metaDescription: 'About' })
  })

  it('keeps a metaTitle the author wrote', async () => {
    const res = await request.post('/api/posts').set('Content-Type', 'application/json')
      .send({ title: 'Hello', seo: { metaTitle: 'Mine' } })
    expect(res.status).toBe(201)
    expect(await storedSeo(res.body.id)).toEqual({ metaTitle: 'Mine' })
  })

  it('renaming a post does not replace its stored seo group', async () => {
    const created = await request.post('/api/posts').set('Content-Type', 'application/json')
      .send({ title: 'Hello', seo: { metaDescription: 'About' } })
    const res = await request.patch(`/api/posts/${created.body.id}`).set('Content-Type', 'application/json')
      .send({ title: 'Renamed' })
    expect(res.body.error).toBeUndefined()
    expect(res.status).toBe(200)
    expect(await storedSeo(created.body.id)).toEqual({ metaTitle: 'Hello | Site', metaDescription: 'About' })
  })
})
