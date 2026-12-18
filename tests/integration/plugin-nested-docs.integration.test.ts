import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { randomUUID } from 'node:crypto'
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

/** Inserts a chain of pages straight into the table, root first; faster than one POST per level. */
async function seedChain (prefix: string, length: number, parent: string | null): Promise<string[]> {
  const ids = Array.from({ length }, () => randomUUID())
  for (let i = 0; i < length; i++) {
    await pool.sql.unsafe('INSERT INTO "pages" (id, title, parent) VALUES ($1, $2, $3)', [ids[i]!, `${prefix}${i}`, i === 0 ? parent : ids[i - 1]!])
  }
  return ids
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

  it('refuses a move that would put a page below it deeper than 100 levels, so every page still saves', async () => {
    // a59 has 59 ancestors: b0 under it would have 60 and b41 101, one past what a save accepts
    const a = await seedChain('A', 60, null)
    const b = await seedChain('B', 42, null)
    const moved = await request.patch(`/api/pages/${b[0]!}`).set('Content-Type', 'application/json').send({ parent: a[59]! })
    expect(moved.status).toBe(400)
    expect(JSON.stringify(moved.body)).toMatch(/deeper than 100 levels/)
    const rows = await pool.sql.unsafe('SELECT parent FROM "pages" WHERE id = $1', [b[0]!])
    expect(rows[0]?.parent).toBeNull()
    const leaf = await request.patch(`/api/pages/${b[41]!}`).set('Content-Type', 'application/json').send({ title: 'Leaf' })
    expect(leaf.status).toBe(200)
  }, 60_000)

  it('refuses that move through the Local API too, when the caller sends a long trail with it', async () => {
    const a = await seedChain('A', 60, null)
    const b = await seedChain('B', 42, null)
    const sent = Array.from({ length: 150 }, (_, i) => ({ id: randomUUID(), label: `X${i}` }))
    const moved = await app.cms.api.update({ collection: 'pages', id: b[0]!, data: { parent: a[59]!, breadcrumbs: sent } })
    expect(moved.isErr()).toBe(true)
    expect(moved.isErr() ? moved.error.message : '').toMatch(/deeper than 100 levels/)
    const rows = await pool.sql.unsafe('SELECT parent FROM "pages" WHERE id = $1', [b[0]!])
    expect(rows[0]?.parent).toBeNull()
    const leaf = await request.patch(`/api/pages/${b[41]!}`).set('Content-Type', 'application/json').send({ title: 'Leaf' })
    expect(leaf.status).toBe(200)
  }, 60_000)

  it('a Local API move sent with the moved page\'s new trail still rewrites the trails below it', async () => {
    const home = await create('Home')
    const docs = await create('Docs')
    const install = await create('Install', docs.id)
    const sent = [{ id: home.id, label: 'Home' }, { id: docs.id, label: 'Docs' }]
    const moved = await app.cms.api.update({ collection: 'pages', id: docs.id, data: { parent: home.id, breadcrumbs: sent } })
    expect(moved.isOk()).toBe(true)
    expect(await storedTrail(install.id)).toEqual([...sent, { id: install.id, label: 'Install' }])
  })

  it('refuses that move when the deepest page below holds an old trail a caller wrote', async () => {
    const a = await seedChain('A', 60, null)
    const b = await seedChain('B', 42, null)
    // What a row stored before the plugin owned the trail could hold: any caller's list
    const old = [...Array.from({ length: 150 }, (_, i) => ({ id: randomUUID(), label: `X${i}` })), { id: b[41]!, label: 'B41' }]
    await pool.sql.unsafe('UPDATE "pages" SET breadcrumbs = $1::text::jsonb WHERE id = $2', [JSON.stringify(old), b[41]!])
    const moved = await request.patch(`/api/pages/${b[0]!}`).set('Content-Type', 'application/json').send({ parent: a[59]! })
    expect(moved.status).toBe(400)
    expect(JSON.stringify(moved.body)).toMatch(/would put [0-9a-f-]+ deeper than 100 levels/)
    const rows = await pool.sql.unsafe('SELECT parent FROM "pages" WHERE id = $1', [b[0]!])
    expect(rows[0]?.parent).toBeNull()
  }, 60_000)

  it('allows a move that puts the deepest page exactly 100 levels down, and that page still saves', async () => {
    const a = await seedChain('A', 60, null)
    const b = await seedChain('B', 41, null)
    const moved = await request.patch(`/api/pages/${b[0]!}`).set('Content-Type', 'application/json').send({ parent: a[59]! })
    expect(moved.status).toBe(200)
    expect(await storedTrail(b[40]!)).toHaveLength(101)
    const leaf = await request.patch(`/api/pages/${b[40]!}`).set('Content-Type', 'application/json').send({ title: 'Leaf' })
    expect(leaf.status).toBe(200)
  }, 60_000)
})

// The lock hook drops a trail the caller sends, so an update that sent only a trail reached SQL
// with nothing to set and failed with "syntax error at or near WHERE"; before the drop it worked.
describe('an update that sends only a trail, or nothing', () => {
  it('Local API: succeeds and leaves the real trail', async () => {
    const home = await create('Home')
    const docs = await create('Docs', home.id)
    const sent = JSON.stringify([{ id: 'x', label: 'X' }])
    const updated = await app.cms.api.update({ collection: 'pages', id: docs.id, data: { breadcrumbs: sent } })
    expect(updated.isOk() ? 'ok' : updated.error.message).toBe('ok')
    expect(await storedTrail(docs.id)).toEqual([{ id: home.id, label: 'Home' }, { id: docs.id, label: 'Docs' }])
  })

  it('REST PATCH (a JSON field takes JSON text): answers 200 with the real trail', async () => {
    const home = await create('Home')
    const res = await request.patch(`/api/pages/${home.id}`).set('Content-Type', 'application/json')
      .send({ breadcrumbs: JSON.stringify([{ id: 'x', label: 'X' }]) })
    expect(res.body.error).toBeUndefined()
    expect(res.status).toBe(200)
    expect(res.body.breadcrumbs).toEqual([{ id: home.id, label: 'Home' }])
    expect(await storedTrail(home.id)).toEqual([{ id: home.id, label: 'Home' }])
  })

  it('Local API update {} returns the document unchanged', async () => {
    const home = await create('Home')
    const updated = await app.cms.api.update({ collection: 'pages', id: home.id, data: {} })
    expect(updated.isOk() ? updated.value.title : updated.error.message).toBe('Home')
  })

  it('Local API update {} of a page that does not exist is still not found', async () => {
    const updated = await app.cms.api.update({ collection: 'pages', id: randomUUID(), data: {} })
    expect(updated.isErr() ? updated.error.code : 'ok').toBe('NOT_FOUND')
  })
})
