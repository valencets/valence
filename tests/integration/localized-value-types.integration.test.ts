import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import supertest from 'supertest'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// An update of a localized field merges one locale's value into the JSONB column. The merge
// bound the value as text, so an array, a group or a json object was stored as the string
// "[object Object]" and a number or a boolean as a string. Since writes with no locale go to
// the default locale, a plain REST PATCH destroyed the value. Every value type must round-trip.

const TEST_DB = 'valence_localized_value_types_integration_test'

const pages = collection({
  slug: 'pages',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  fields: [
    field.text({ name: 'slug', required: true }),
    field.array({ name: 'tags', localized: true, fields: [field.text({ name: 'label' })] }),
    field.group({ name: 'seo', localized: true, fields: [field.text({ name: 'desc' })] }),
    field.json({ name: 'meta', localized: true }),
    field.number({ name: 'rank', localized: true }),
    field.boolean({ name: 'featured', localized: true })
  ]
})

const localization = {
  defaultLocale: 'en',
  locales: [{ code: 'en', label: 'English' }, { code: 'es', label: 'Español' }],
  fallback: false
}

const first = { tags: [{ label: 'a' }], seo: { desc: 'd' }, meta: { n: 1 }, rank: 1, featured: false }
const second = { tags: [{ label: 'b' }, { label: 'c' }], seo: { desc: 'e' }, meta: { n: 2, list: [1, 2] }, rank: 5, featured: true }
const names = ['tags', 'seo', 'meta', 'rank', 'featured'] as const

let pool: DbPool
let app: TestApp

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
  await pool.sql.unsafe(generateCreateTableSql(pages, true))
  app = await startTestApp({ pool, collections: [pages], requireAuth: false, localization })
}, DB_HOOK_TIMEOUT_MS)

afterAll(async () => {
  await app?.close()
  await closePool(pool)
  const adminSql = createAdminSql()
  await adminSql`
    SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = ${TEST_DB} AND pid <> pg_backend_pid()
  `
  await adminSql.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`)
  await adminSql.end()
}, DB_HOOK_TIMEOUT_MS)

// The raw columns, with each locale's JSON type, so a string "5" cannot pass for the number 5
async function stored (slug: string): Promise<Record<string, unknown>> {
  const rows = await pool.sql.unsafe(
    'SELECT "tags", "seo", "meta", "rank", "featured", jsonb_typeof("rank"->\'en\') AS "rankType", jsonb_typeof("featured"->\'en\') AS "featuredType" FROM "pages" WHERE "slug" = $1',
    [slug]
  )
  return rows[0] as Record<string, unknown>
}

async function create (slug: string): Promise<string> {
  const created = await app.cms.api.create({ collection: 'pages', data: { slug, ...first } })
  expect(created.isOk() ? '' : created.error.message).toBe('')
  return created.isOk() ? String(created.value.id) : ''
}

function pick (doc: Record<string, unknown> | undefined): Record<string, unknown> {
  return Object.fromEntries(names.map(n => [n, doc?.[n]]))
}

describe('localized updates of non-text values', () => {
  it('a Local API update with no locale stores arrays, groups, json, numbers and booleans as themselves', async () => {
    const id = await create('local-none')
    const updated = await app.cms.api.update({ collection: 'pages', id, data: second })
    expect(updated.isOk() ? '' : updated.error.message).toBe('')
    const row = await stored('local-none')
    for (const n of names) expect(row[n]).toEqual({ en: second[n] })
    expect([row.rankType, row.featuredType]).toEqual(['number', 'boolean'])
    const read = await app.cms.api.findByID({ collection: 'pages', id, locale: 'en' })
    expect(pick(read.isOk() ? read.value : undefined)).toEqual(second)
  })

  it('a Local API update in a locale stores that locale as values and keeps the default', async () => {
    const id = await create('local-es')
    const updated = await app.cms.api.update({ collection: 'pages', id, data: second, locale: 'es' })
    expect(updated.isOk() ? '' : updated.error.message).toBe('')
    const row = await stored('local-es')
    for (const n of names) expect(row[n]).toEqual({ en: first[n], es: second[n] })
    const read = await app.cms.api.findByID({ collection: 'pages', id, locale: 'es' })
    expect(pick(read.isOk() ? read.value : undefined)).toEqual(second)
  })

  it('a REST PATCH with no ?locale stores the values in the default locale, and a GET reads them back', async () => {
    const id = await create('rest-none')
    const patch = await supertest(app.server).patch(`/api/pages/${id}`).send(second)
    expect(patch.status).toBe(200)
    const row = await stored('rest-none')
    for (const n of names) expect(row[n]).toEqual({ en: second[n] })
    expect([row.rankType, row.featuredType]).toEqual(['number', 'boolean'])
    const get = await supertest(app.server).get(`/api/pages/${id}?locale=en`)
    expect(pick(get.body as Record<string, unknown>)).toEqual(second)
  })

  it('a REST PATCH with ?locale=es stores the values in es and keeps en', async () => {
    const id = await create('rest-es')
    const patch = await supertest(app.server).patch(`/api/pages/${id}?locale=es`).send(second)
    expect(patch.status).toBe(200)
    const row = await stored('rest-es')
    for (const n of names) expect(row[n]).toEqual({ en: first[n], es: second[n] })
  })

  it('a null clears only the locale written', async () => {
    const id = await create('local-null')
    await app.cms.api.update({ collection: 'pages', id, data: second, locale: 'es' })
    const updated = await app.cms.api.update({ collection: 'pages', id, data: { meta: null, rank: null } })
    expect(updated.isOk() ? '' : updated.error.message).toBe('')
    const row = await stored('local-null')
    expect(row.meta).toEqual({ en: null, es: second.meta })
    expect(row.rank).toEqual({ en: null, es: second.rank })
  })
})
