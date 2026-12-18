import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import supertest from 'supertest'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import type { LocalizationConfig } from '@valencets/cms'
import { createGraphQLRoutes } from '@valencets/graphql'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// `localization.fallback` was accepted and never read: a read in a locale with no
// translation always got the default locale's value. With `fallback: false` it must get
// null instead, on the Local API, REST and GraphQL alike; left out, reads still fall back.

const TEST_DB = 'valence_localized_fallback_integration_test'

const articles = collection({
  slug: 'articles',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  fields: [
    field.text({ name: 'title', required: true, localized: true }),
    field.number({ name: 'rank', localized: true }),
    field.text({ name: 'slug', required: true })
  ]
})

const locales = [{ code: 'en', label: 'English' }, { code: 'es', label: 'Español' }]

let pool: DbPool
let withFallback: TestApp
let noFallback: TestApp
let gqlWith: Server
let gqlWithout: Server
let id = ''

function graphqlServer (app: TestApp): Server {
  const gql = createGraphQLRoutes(app.cms).get('/graphql')
  return createServer((req, res) => { gql?.POST?.(req, res, {})?.catch(() => res.end()) })
}

async function start (localization: LocalizationConfig): Promise<TestApp> {
  return startTestApp({ pool, collections: [articles], requireAuth: false, localization })
}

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
  await pool.sql.unsafe(generateCreateTableSql(articles, true))

  withFallback = await start({ defaultLocale: 'en', locales })
  noFallback = await start({ defaultLocale: 'en', locales, fallback: false })
  gqlWith = graphqlServer(withFallback)
  gqlWithout = graphqlServer(noFallback)

  const created = await withFallback.cms.api.create({ collection: 'articles', data: { title: 'Hello', rank: 3, slug: 'hello' }, locale: 'en' })
  if (created.isErr()) throw new Error(created.error.message)
  id = String(created.value.id)
}, DB_HOOK_TIMEOUT_MS)

afterAll(async () => {
  gqlWith?.close()
  gqlWithout?.close()
  await withFallback?.close()
  await noFallback?.close()
  await closePool(pool)
  const adminSql = createAdminSql()
  await adminSql`
    SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = ${TEST_DB} AND pid <> pg_backend_pid()
  `
  await adminSql.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`)
  await adminSql.end()
}, DB_HOOK_TIMEOUT_MS)

interface Fields { readonly title: unknown; readonly rank: unknown; readonly slug: unknown }

function pick (doc: unknown): Fields {
  const d = doc as Fields
  return { title: d.title, rank: d.rank === null || d.rank === undefined ? d.rank : Number(d.rank), slug: d.slug }
}

async function localById (app: TestApp, locale: string): Promise<Fields> {
  const found = await app.cms.api.findByID({ collection: 'articles', id, locale })
  expect(found.isOk(), found.isErr() ? found.error.message : '').toBe(true)
  return pick(found.isOk() ? found.value : null)
}

async function localList (app: TestApp, locale: string, filters?: Record<string, string>): Promise<Fields[]> {
  const found = await app.cms.api.find({ collection: 'articles', locale, filters })
  expect(found.isOk(), found.isErr() ? found.error.message : '').toBe(true)
  const value = found.isOk() ? found.value : []
  return (Array.isArray(value) ? value : value.docs).map(pick)
}

async function restById (app: TestApp, locale: string): Promise<Fields> {
  const res = await supertest(app.server).get(`/api/articles/${id}?locale=${locale}`)
  expect(res.status).toBe(200)
  return pick(res.body)
}

async function restList (app: TestApp, locale: string): Promise<Fields[]> {
  const res = await supertest(app.server).get(`/api/articles?locale=${locale}`)
  expect(res.status).toBe(200)
  const docs = (Array.isArray(res.body) ? res.body : res.body.docs) as unknown[]
  return docs.map(pick)
}

async function graphqlList (server: Server, locale: string): Promise<Fields[]> {
  const res = await supertest(server).post('/graphql').set('Content-Type', 'application/json')
    .send({ query: `{ articles(locale: "${locale}") { title rank slug } }` })
  expect(res.status).toBe(200)
  expect(res.body.errors).toBeUndefined()
  return (res.body.data.articles as unknown[]).map(pick)
}

const english: Fields = { title: 'Hello', rank: 3, slug: 'hello' }
const untranslated: Fields = { title: null, rank: null, slug: 'hello' }

describe('localization.fallback left out (falls back)', () => {
  it('reads the default locale where the asked locale has no value, on every read path', async () => {
    expect(await localById(withFallback, 'es')).toEqual(english)
    expect(await localList(withFallback, 'es')).toEqual([english])
    expect(await restById(withFallback, 'es')).toEqual(english)
    expect(await restList(withFallback, 'es')).toEqual([english])
    expect(await graphqlList(gqlWith, 'es')).toEqual([english])
  })

  it('matches a filter on the fallen-back value', async () => {
    expect(await localList(withFallback, 'es', { title: 'Hello' })).toEqual([english])
  })
})

describe('localization.fallback: false', () => {
  it('reads null where the asked locale has no value, on every read path', async () => {
    expect(await localById(noFallback, 'es')).toEqual(untranslated)
    expect(await localList(noFallback, 'es')).toEqual([untranslated])
    expect(await restById(noFallback, 'es')).toEqual(untranslated)
    expect(await restList(noFallback, 'es')).toEqual([untranslated])
    expect(await graphqlList(gqlWithout, 'es')).toEqual([untranslated])
  })

  it('does not match a filter against another locale\'s value', async () => {
    expect(await localList(noFallback, 'es', { title: 'Hello' })).toEqual([])
  })

  it('leaves the admin list falling back, so an editor can find the untranslated row', async () => {
    const res = await supertest(noFallback.server).get('/admin/articles?locale=es')
    expect(res.status).toBe(200)
    expect(res.text).toContain('Hello')
  })

  it('still reads the default locale itself', async () => {
    expect(await localById(noFallback, 'en')).toEqual(english)
    expect(await restById(noFallback, 'en')).toEqual(english)
  })

  it('reads a translation once the locale has one', async () => {
    const updated = await noFallback.cms.api.update({ collection: 'articles', id, data: { title: 'Hola' }, locale: 'es' })
    expect(updated.isOk(), updated.isErr() ? updated.error.message : '').toBe(true)

    expect(await localById(noFallback, 'es')).toEqual({ title: 'Hola', rank: null, slug: 'hello' })
    expect(await restById(noFallback, 'es')).toEqual({ title: 'Hola', rank: null, slug: 'hello' })
    expect(await localById(withFallback, 'es')).toEqual({ title: 'Hola', rank: 3, slug: 'hello' })
  })
})
