import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { buildCms, collection, field, generateCreateTableSql } from '@valencets/cms'
import type { CmsInstance } from '@valencets/cms'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// With localization on, localized text columns are JSONB. The search trigger wrote
// COALESCE(<jsonb>, ''), which Postgres rejects, so no localized row could be saved.

const TEST_DB = 'valence_localized_search_integration_test'

const articles = collection({
  slug: 'articles',
  timestamps: true,
  fields: [
    field.text({ name: 'title', required: true, localized: true }),
    field.text({ name: 'slug', required: true })
  ]
})

let pool: DbPool
let cms: CmsInstance

beforeAll(async () => {
  const adminSql = createAdminSql()
  await adminSql.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`)
  await adminSql.unsafe(`CREATE DATABASE ${TEST_DB}`)
  await adminSql.end()

  pool = createPool(getTestDbConfig(TEST_DB))
  await pool.sql.unsafe('CREATE EXTENSION IF NOT EXISTS "pgcrypto";')
  await pool.sql.unsafe(generateCreateTableSql(articles, true))
  const built = buildCms({
    db: pool,
    secret: 'test-secret',
    collections: [articles],
    localization: { defaultLocale: 'en', locales: [{ code: 'en', label: 'English' }, { code: 'es', label: 'Español' }] }
  })
  if (built.isErr()) throw new Error(built.error.message)
  cms = built.value
}, DB_HOOK_TIMEOUT_MS)

afterAll(async () => {
  await closePool(pool)
  const adminSql = createAdminSql()
  await adminSql`
    SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = ${TEST_DB} AND pid <> pg_backend_pid()
  `
  await adminSql.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`)
  await adminSql.end()
}, DB_HOOK_TIMEOUT_MS)

describe('localized collections in real Postgres', () => {
  it('saves a localized row, adds a translation and finds it by a word from either locale', async () => {
    const created = await cms.api.create({ collection: 'articles', data: { title: 'Lighthouse keeper', slug: 'keeper' }, locale: 'en' })
    expect(created.isOk(), created.isErr() ? created.error.message : '').toBe(true)
    const id = String(created.isOk() ? created.value.id : '')

    const updated = await cms.api.update({ collection: 'articles', id, data: { title: 'Guardián del faro' }, locale: 'es' })
    expect(updated.isOk(), updated.isErr() ? updated.error.message : '').toBe(true)

    const rows = await pool.sql`SELECT "title" FROM "articles" WHERE "id" = ${id}`
    expect((rows[0] as { title: unknown }).title).toEqual({ en: 'Lighthouse keeper', es: 'Guardián del faro' })

    for (const word of ['lighthouse', 'faro']) {
      const found = await cms.api.find({ collection: 'articles', search: word })
      expect(found.isOk()).toBe(true)
      const docs = found.isOk() ? found.value : []
      expect(Array.isArray(docs) ? docs.length : docs.docs.length, word).toBe(1)
    }
  })
})
