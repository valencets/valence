import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import supertest from 'supertest'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import { createGraphQLRoutes } from '@valencets/graphql'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// Writes to a localized field that name no locale. A REST POST, a Local API create and a
// GraphQL create stored the bare value ("Neu") in the JSONB column, where every localized
// read looks up `title->>'en'`: the value read null in every locale. GraphQL mutations
// took no locale at all.

const TEST_DB = 'valence_localized_writes_integration_test'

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
let app: TestApp
let gql: Server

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

  app = await startTestApp({ pool, collections: [articles], requireAuth: false, localization: { defaultLocale: 'en', locales, fallback: false } })
  const route = createGraphQLRoutes(app.cms).get('/graphql')
  gql = createServer((req, res) => { route?.POST?.(req, res, {})?.catch(() => res.end()) })
}, DB_HOOK_TIMEOUT_MS)

afterAll(async () => {
  gql?.close()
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

async function stored (slug: string): Promise<{ title: unknown, rank: unknown }> {
  const rows = await pool.sql.unsafe('SELECT "title", "rank" FROM "articles" WHERE "slug" = $1', [slug])
  return rows[0] as { title: unknown, rank: unknown }
}

async function titleIn (id: string, locale: string): Promise<unknown> {
  const doc = await app.cms.api.findByID({ collection: 'articles', id, locale })
  return doc.isOk() ? doc.value?.title : `error: ${doc.error.message}`
}

interface Reply {
  readonly data?: { readonly [key: string]: { readonly [key: string]: unknown } | null } | null
  readonly errors?: ReadonlyArray<{ readonly message: string }>
}

async function ask (query: string): Promise<Reply> {
  const res = await supertest(gql).post('/graphql').set('Content-Type', 'application/json').send({ query })
  return res.body as Reply
}

describe('localized writes that name no locale', () => {
  it('a Local API create stores the value in the default locale, where every read finds it', async () => {
    const created = await app.cms.api.create({ collection: 'articles', data: { title: 'Neu', rank: 4, slug: 'local-create' } })
    expect(created.isOk()).toBe(true)
    expect(await stored('local-create')).toEqual({ title: { en: 'Neu' }, rank: { en: 4 } })
    const id = created.isOk() ? String(created.value.id) : ''
    expect(await titleIn(id, 'en')).toBe('Neu')
    expect(await titleIn(id, 'es')).toBeNull()
  })

  it('a Local API create keeps a value given for each locale as it is', async () => {
    const created = await app.cms.api.create({ collection: 'articles', data: { title: { en: 'Hello', es: 'Hola' }, slug: 'local-both' } })
    expect(created.isOk()).toBe(true)
    expect((await stored('local-both')).title).toEqual({ en: 'Hello', es: 'Hola' })
    const id = created.isOk() ? String(created.value.id) : ''
    expect(await titleIn(id, 'es')).toBe('Hola')
  })

  it('a Local API update writes the default locale and leaves the others', async () => {
    const created = await app.cms.api.create({ collection: 'articles', data: { title: 'Hello', slug: 'local-update' } })
    const id = created.isOk() ? String(created.value.id) : ''
    await app.cms.api.update({ collection: 'articles', id, data: { title: 'Hola' }, locale: 'es' })
    const updated = await app.cms.api.update({ collection: 'articles', id, data: { title: 'Hello again' } })
    expect(updated.isOk()).toBe(true)
    expect((await stored('local-update')).title).toEqual({ en: 'Hello again', es: 'Hola' })
  })

  it('a Local API update with a value per locale writes those locales and leaves the others', async () => {
    const created = await app.cms.api.create({ collection: 'articles', data: { title: { en: 'Hello', es: 'Hola' }, slug: 'local-update-both' } })
    const id = created.isOk() ? String(created.value.id) : ''
    const updated = await app.cms.api.update({ collection: 'articles', id, data: { title: { es: 'Hola de nuevo' } } })
    expect(updated.isOk()).toBe(true)
    expect((await stored('local-update-both')).title).toEqual({ en: 'Hello', es: 'Hola de nuevo' })
  })

  it('an update that names a field the collection does not have is refused by name, with or without a locale', async () => {
    const created = await app.cms.api.create({ collection: 'articles', data: { title: 'Hello', slug: 'local-unknown' } })
    const id = created.isOk() ? String(created.value.id) : ''
    for (const locale of [undefined, 'es']) {
      const updated = await app.cms.api.update({ collection: 'articles', id, data: { title: 'X', nope: 'y' }, locale })
      expect(updated.isErr() ? updated.error : null).toEqual({ code: 'INVALID_INPUT', message: 'Invalid field name: nope' })
    }
    expect((await stored('local-unknown')).title).toEqual({ en: 'Hello' })
  })

  it('a locale map naming a locale that is not configured is refused, not stored as the default value', async () => {
    const created = await app.cms.api.create({ collection: 'articles', data: { title: 'Hello', slug: 'local-typo' } })
    const id = created.isOk() ? String(created.value.id) : ''
    for (const title of [{ fr: 'Bonjour' }, { EN: 'Hello' }]) {
      const updated = await app.cms.api.update({ collection: 'articles', id, data: { title } })
      expect(updated.isErr() ? updated.error.code : 'stored').toBe('INVALID_INPUT')
      const made = await app.cms.api.create({ collection: 'articles', data: { title, slug: 'local-typo-new' } })
      expect(made.isErr() ? made.error.code : 'stored').toBe('INVALID_INPUT')
    }
    expect((await stored('local-typo')).title).toEqual({ en: 'Hello' })
    expect(await stored('local-typo-new')).toBeUndefined()
  })

  it('a REST POST and PATCH with no ?locale write the default locale', async () => {
    const post = await supertest(app.server).post('/api/articles').send({ title: 'Neu', slug: 'rest' })
    expect(post.status).toBe(201)
    expect((await stored('rest')).title).toEqual({ en: 'Neu' })
    const id = String(post.body.id)
    const es = await supertest(app.server).patch(`/api/articles/${id}?locale=es`).send({ title: 'Nuevo' })
    expect(es.status).toBe(200)
    const patch = await supertest(app.server).patch(`/api/articles/${id}`).send({ title: 'New' })
    expect(patch.status).toBe(200)
    expect((await stored('rest')).title).toEqual({ en: 'New', es: 'Nuevo' })
    const read = await supertest(app.server).get(`/api/articles/${id}?locale=en`)
    expect(read.body.title).toBe('New')
  })

  it('a GraphQL create with no locale writes the default locale and answers in it', async () => {
    const reply = await ask('mutation { createArticle(data: { title: "Neu", slug: "gql" }) { title slug } }')
    expect(reply.errors).toBeUndefined()
    expect(reply.data?.createArticle).toEqual({ title: 'Neu', slug: 'gql' })
    expect((await stored('gql')).title).toEqual({ en: 'Neu' })
  })

  it('GraphQL create and update take a locale and answer in it', async () => {
    const created = await ask('mutation { createArticle(locale: "es", data: { title: "Nuevo", slug: "gql-es" }) { id title } }')
    expect(created.errors).toBeUndefined()
    expect(created.data?.createArticle?.title).toBe('Nuevo')
    expect((await stored('gql-es')).title).toEqual({ es: 'Nuevo' })
    const id = String(created.data?.createArticle?.id)
    const updated = await ask(`mutation { updateArticle(id: "${id}", locale: "en", data: { title: "New", slug: "gql-es" }) { title } }`)
    expect(updated.errors).toBeUndefined()
    expect(updated.data?.updateArticle).toEqual({ title: 'New' })
    expect((await stored('gql-es')).title).toEqual({ en: 'New', es: 'Nuevo' })
  })

  it('GraphQL mutations refuse a locale that is not configured, and write nothing', async () => {
    const reply = await ask('mutation { createArticle(locale: "xx", data: { title: "X", slug: "gql-xx" }) { title } }')
    expect(reply.errors?.map(e => e.message)).toEqual(['Invalid locale: xx'])
    expect(await stored('gql-xx')).toBeUndefined()
  })
})

describe('a localized update with nothing to set', () => {
  it('returns the document and changes no locale', async () => {
    const created = await app.cms.api.create({ collection: 'articles', data: { title: { en: 'Hello', es: 'Hola' }, slug: 'empty-update' } })
    const id = created.isOk() ? String(created.value.id) : ''
    const updated = await app.cms.api.update({ collection: 'articles', id, data: {}, locale: 'es' })
    expect(updated.isOk() ? updated.value.slug : updated.error.message).toBe('empty-update')
    expect((await stored('empty-update')).title).toEqual({ en: 'Hello', es: 'Hola' })
  })
})
