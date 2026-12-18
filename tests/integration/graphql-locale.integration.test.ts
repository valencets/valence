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

// GraphQL against real Postgres. The single-document query had no `locale` argument, the
// list query read an unknown locale as if it were the default (or as null with
// `fallback: false`) where REST answers 400, and a query with no locale returned null for
// every localized field with a "String cannot represent value: { en: ... }" error.

const TEST_DB = 'valence_graphql_locale_integration_test'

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

interface Reply {
  readonly data?: { readonly [key: string]: unknown } | null
  readonly errors?: ReadonlyArray<{ readonly message: string }>
}

async function ask (server: Server, query: string): Promise<Reply> {
  const res = await supertest(server).post('/graphql').set('Content-Type', 'application/json').send({ query })
  expect(res.status).toBe(200)
  return res.body as Reply
}

const english = { title: 'Hello', rank: 3, slug: 'hello' }

describe('GraphQL locale against Postgres', () => {
  it('reads one document in the asked locale, falling back as REST does', async () => {
    const reply = await ask(gqlWith, `{ article(id: "${id}", locale: "es") { title rank slug } }`)
    expect(reply.errors).toBeUndefined()
    expect(reply.data?.article).toEqual(english)
    const rest = await supertest(withFallback.server).get(`/api/articles/${id}?locale=es`)
    expect({ title: rest.body.title, rank: Number(rest.body.rank), slug: rest.body.slug }).toEqual(english)
  })

  it('reads null for an untranslated field of one document with fallback: false', async () => {
    const reply = await ask(gqlWithout, `{ article(id: "${id}", locale: "es") { title rank slug } }`)
    expect(reply.errors).toBeUndefined()
    expect(reply.data?.article).toEqual({ title: null, rank: null, slug: 'hello' })
  })

  it('reads the default locale when the query names none, on the list and on one document', async () => {
    const list = await ask(gqlWithout, '{ articles { title rank slug } }')
    expect(list.errors).toBeUndefined()
    expect(list.data?.articles).toEqual([english])
    const one = await ask(gqlWithout, `{ article(id: "${id}") { title rank slug } }`)
    expect(one.errors).toBeUndefined()
    expect(one.data?.article).toEqual(english)
  })

  it('refuses a locale that is not configured, on the list and on one document, as REST does', async () => {
    const rest = await supertest(withFallback.server).get('/api/articles?locale=xx')
    expect(rest.status).toBe(400)
    for (const server of [gqlWith, gqlWithout]) {
      const list = await ask(server, '{ articles(locale: "xx") { title } }')
      expect(list.errors?.map(e => e.message)).toEqual(['Invalid locale: xx'])
      expect(list.data?.articles ?? null).toBeNull()
      const one = await ask(server, `{ article(id: "${id}", locale: "xx") { title } }`)
      expect(one.errors?.map(e => e.message)).toEqual(['Invalid locale: xx'])
      expect(one.data?.article ?? null).toBeNull()
    }
  })
})
