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

// An app with no localization keeps a field marked `localized` in a plain column. A locale
// on a write (GraphQL `locale:`, REST `?locale=`, the Local API's `locale`) still wrapped the
// value as `{ es: ... }`: a create stored "[object Object]" in the TEXT column and an update
// answered Postgres's "COALESCE types text and jsonb cannot be matched". Without
// localization a locale means nothing, so it is ignored.

const TEST_DB = 'valence_locale_without_localization_integration_test'

const notes = collection({
  slug: 'notes',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  fields: [
    field.text({ name: 'title', required: true, localized: true }),
    field.text({ name: 'slug', required: true })
  ]
})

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
  await pool.sql.unsafe(generateCreateTableSql(notes, false))
  app = await startTestApp({ pool, collections: [notes], requireAuth: false })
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

async function storedTitle (slug: string): Promise<unknown> {
  const rows = await pool.sql.unsafe('SELECT "title" FROM "notes" WHERE "slug" = $1', [slug])
  return rows[0]?.title
}

interface Reply {
  readonly data?: { readonly [key: string]: { readonly [key: string]: unknown } | null } | null
  readonly errors?: ReadonlyArray<{ readonly message: string }>
}

async function ask (query: string): Promise<Reply> {
  const res = await supertest(gql).post('/graphql').set('Content-Type', 'application/json').send({ query })
  return res.body as Reply
}

describe('a locale on an app without localization', () => {
  it('is ignored by GraphQL create and update, which write the plain column', async () => {
    const created = await ask('mutation { createNote(locale: "es", data: { title: "Hola", slug: "gql" }) { id title } }')
    expect(created.errors).toBeUndefined()
    expect(created.data?.createNote?.title).toBe('Hola')
    expect(await storedTitle('gql')).toBe('Hola')
    const id = String(created.data?.createNote?.id)
    const updated = await ask(`mutation { updateNote(id: "${id}", locale: "es", data: { title: "Adios" }) { title } }`)
    expect(updated.errors).toBeUndefined()
    expect(updated.data?.updateNote).toEqual({ title: 'Adios' })
    expect(await storedTitle('gql')).toBe('Adios')
  })

  it('is ignored by a GraphQL read, which answers the plain value', async () => {
    await app.cms.api.create({ collection: 'notes', data: { title: 'Plain', slug: 'gql-read' } })
    const reply = await ask('{ notes(locale: "es") { title slug } }')
    expect(reply.errors).toBeUndefined()
    expect(reply.data?.notes).toContainEqual({ title: 'Plain', slug: 'gql-read' })
  })

  it('is ignored by REST POST, PATCH and GET with ?locale=', async () => {
    const post = await supertest(app.server).post('/api/notes?locale=es').send({ title: 'Hola', slug: 'rest' })
    expect(post.status).toBe(201)
    expect(await storedTitle('rest')).toBe('Hola')
    const patch = await supertest(app.server).patch(`/api/notes/${String(post.body.id)}?locale=es`).send({ title: 'Adios' })
    expect(patch.status).toBe(200)
    expect(await storedTitle('rest')).toBe('Adios')
    const get = await supertest(app.server).get(`/api/notes/${String(post.body.id)}?locale=es`)
    expect(get.status).toBe(200)
    expect(get.body.title).toBe('Adios')
  })

  it('is ignored by the Local API on create, update and find', async () => {
    const created = await app.cms.api.create({ collection: 'notes', data: { title: 'Hola', slug: 'local' }, locale: 'es' })
    expect(created.isOk() ? created.value.title : created.error.message).toBe('Hola')
    const id = created.isOk() ? String(created.value.id) : ''
    const updated = await app.cms.api.update({ collection: 'notes', id, data: { title: 'Adios' }, locale: 'es' })
    expect(updated.isOk() ? updated.value.title : updated.error.message).toBe('Adios')
    const found = await app.cms.api.findByID({ collection: 'notes', id, locale: 'es' })
    expect(found.isOk() ? found.value?.title : found.error.message).toBe('Adios')
    expect(await storedTitle('local')).toBe('Adios')
  })
})
