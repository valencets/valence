import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import supertest from 'supertest'
import { createGraphQLRoutes } from '@valencets/graphql'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import type { DocumentData } from '@valencets/cms'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// The Local API (what GraphQL, the media upload and user code call) ran no field validation:
// it stored '' in a required text column, a JSON string in a multiselect, and read a
// zone-less time in the server's zone. REST refused all of those. Same rules, real Postgres.

const TEST_DB = 'valence_local_validation_integration_test'

const tasks = collection({
  slug: 'tasks',
  fields: [
    field.text({ name: 'title', required: true }),
    field.number({ name: 'rank' }),
    field.select({ name: 'status', options: [{ label: 'Open', value: 'open' }, { label: 'Done', value: 'done' }] }),
    field.multiselect({ name: 'tags', options: [{ label: 'X', value: 'x' }, { label: 'Y', value: 'y' }] }),
    field.relation({ name: 'owner', relationTo: 'tasks' }),
    field.date({ name: 'due' }),
    field.json({ name: 'meta' }),
    field.group({ name: 'seo', fields: [field.text({ name: 'metaTitle' })] })
  ]
})

const pages = collection({
  slug: 'pages',
  fields: [
    field.text({ name: 'title', required: true, localized: true }),
    field.text({ name: 'slug', required: true })
  ]
})

let pool: DbPool
let app: TestApp
let savedTz: string | undefined
let gql: Server

async function count (table: string): Promise<number> {
  const rows = await pool.sql.unsafe(`SELECT count(*)::int AS n FROM "${table}"`)
  return Number(rows[0]?.n)
}

async function refused (data: DocumentData): Promise<string> {
  const before = await count('tasks')
  const result = await app.cms.api.create({ collection: 'tasks', data })
  expect(await count('tasks')).toBe(before)
  expect(result.isErr() && result.error.code).toBe('INVALID_INPUT')
  return result.isErr() ? result.error.message : ''
}

beforeAll(async () => {
  // A zone that is not UTC, so a zone-less time read in the server's zone shows
  savedTz = process.env.TZ
  process.env.TZ = 'America/Chicago'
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
  await pool.sql.unsafe(generateCreateTableSql(tasks))
  await pool.sql.unsafe(generateCreateTableSql(pages, true))
  app = await startTestApp({
    pool,
    collections: [tasks, pages],
    requireAuth: false,
    localization: { defaultLocale: 'en', locales: [{ code: 'en', label: 'English' }, { code: 'es', label: 'Español' }] }
  })
  const routes = createGraphQLRoutes(app.cms).get('/graphql')
  gql = createServer((req, res) => { routes?.POST?.(req, res, {})?.catch(() => res.end()) })
}, DB_HOOK_TIMEOUT_MS)

afterAll(async () => {
  gql?.close()
  if (savedTz === undefined) delete process.env.TZ
  else process.env.TZ = savedTz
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

describe('Local API create in Postgres refuses what REST refuses', () => {
  it('runs in a zone that is not UTC', () => {
    expect(new Date('2026-12-01T00:00:00Z').getDate()).toBe(30)
  })

  it('refuses a blank required text field', async () => {
    expect(await refused({ title: '' })).toBe('Validation failed: title: Required')
  })

  it('refuses a fraction in a whole-number field', async () => {
    expect(await refused({ title: 'A', rank: 2.5 })).toMatch(/^Validation failed: rank: /)
  })

  it('refuses a select value that is not an option', async () => {
    expect(await refused({ title: 'A', status: 'lost' })).toMatch(/^Validation failed: status: /)
  })

  it('refuses a multiselect given as a JSON string', async () => {
    expect(await refused({ title: 'A', tags: JSON.stringify(['x']) })).toMatch(/^Validation failed: tags: /)
  })

  it('refuses a relation that is not a UUID', async () => {
    expect(await refused({ title: 'A', owner: 'bob' })).toMatch(/^Validation failed: owner: /)
  })

  it('refuses a date that names no real day', async () => {
    expect(await refused({ title: 'A', due: '2026-02-30' })).toBe('Validation failed: due: Must be an ISO 8601 date')
  })

  it('refuses JSON text that does not parse', async () => {
    expect(await refused({ title: 'A', meta: '{oops' })).toBe('Validation failed: meta: Invalid JSON')
  })

  it('stores a zone-less time as UTC and a multiselect as an array', async () => {
    const created = await app.cms.api.create({ collection: 'tasks', data: { title: 'Kept', due: '2026-12-01T10:00', tags: ['x', 'y'] as unknown as DocumentData['tags'] } })
    expect(created.isOk()).toBe(true)
    const id = created.isOk() ? String(created.value.id) : ''
    const rows = await pool.sql.unsafe('SELECT to_char("due" AT TIME ZONE \'UTC\', \'YYYY-MM-DD HH24:MI\') AS due, jsonb_typeof("tags") AS tags FROM "tasks" WHERE "id" = $1', [id])
    expect(rows[0]).toEqual({ due: '2026-12-01 10:00', tags: 'array' })
  })
})

describe('Local API update in Postgres validates only the fields sent', () => {
  let id = ''

  beforeAll(async () => {
    const created = await app.cms.api.create({ collection: 'tasks', data: { title: 'Original', rank: 1 } })
    id = created.isOk() ? String(created.value.id) : ''
  }, DB_HOOK_TIMEOUT_MS)

  it('takes a partial update', async () => {
    const updated = await app.cms.api.update({ collection: 'tasks', id, data: { rank: 4 } })
    expect(updated.isOk() && [updated.value.title, Number(updated.value.rank)]).toEqual(['Original', 4])
  })

  it('refuses a blank required field and leaves the row alone', async () => {
    const updated = await app.cms.api.update({ collection: 'tasks', id, data: { title: ' ' } })
    expect(updated.isErr() && updated.error).toEqual({ code: 'INVALID_INPUT', message: 'Validation failed: title: Required' })
    const rows = await pool.sql.unsafe('SELECT "title" FROM "tasks" WHERE "id" = $1', [id])
    expect(rows[0]?.title).toBe('Original')
  })

  it('refuses a multiselect given as a JSON string', async () => {
    const updated = await app.cms.api.update({ collection: 'tasks', id, data: { tags: '["x"]' } })
    expect(updated.isErr() && updated.error.code).toBe('INVALID_INPUT')
  })
})

describe('Local API localized writes in Postgres check every locale', () => {
  it('refuses a blank locale in a value that names its locales', async () => {
    const before = await count('pages')
    const created = await app.cms.api.create({ collection: 'pages', data: { title: { en: 'Hello', es: '' }, slug: 'hello' } as unknown as DocumentData })
    expect(created.isErr() && created.error).toEqual({ code: 'INVALID_INPUT', message: 'Validation failed: title.es: Required' })
    expect(await count('pages')).toBe(before)
  })

  it('refuses a blank value in one locale', async () => {
    const created = await app.cms.api.create({ collection: 'pages', data: { title: '', slug: 'blank' }, locale: 'es' })
    expect(created.isErr() && created.error.message).toBe('Validation failed: title: Required')
  })
})

interface Reply {
  readonly data?: { readonly [key: string]: { readonly [key: string]: unknown } | null } | null
  readonly errors?: ReadonlyArray<{ readonly message: string, readonly extensions?: { readonly code?: unknown } }>
}

async function ask (query: string): Promise<Reply> {
  const res = await supertest(gql).post('/graphql').set('Content-Type', 'application/json').send({ query })
  expect(res.status).toBe(200)
  return res.body as Reply
}

function refusal (reply: Reply): { message: string | undefined, code: unknown } {
  return { message: reply.errors?.[0]?.message, code: reply.errors?.[0]?.extensions?.code }
}

describe('GraphQL mutations in Postgres validate like REST', () => {
  let id = ''

  beforeAll(async () => {
    const created = await app.cms.api.create({ collection: 'tasks', data: { title: 'From GraphQL', rank: 1 } })
    id = created.isOk() ? String(created.value.id) : ''
  }, DB_HOOK_TIMEOUT_MS)

  it('refuses a blank required field on create with INVALID_INPUT and writes nothing', async () => {
    const before = await count('tasks')
    const reply = await ask('mutation { createTask(data: { title: "" }) { id } }')
    expect(refusal(reply)).toEqual({ message: 'Validation failed: title: Required', code: 'INVALID_INPUT' })
    expect(await count('tasks')).toBe(before)
  })

  it('refuses a date that names no real day', async () => {
    const reply = await ask('mutation { createTask(data: { title: "A", due: "2026-02-30" }) { id } }')
    expect(refusal(reply)).toEqual({ message: 'Validation failed: due: Must be an ISO 8601 date', code: 'INVALID_INPUT' })
  })

  it('takes a partial update and writes a zone-less time as UTC', async () => {
    const reply = await ask(`mutation { updateTask(id: "${id}", data: { due: "2026-12-01T10:00" }) { title } }`)
    expect(reply.errors).toBeUndefined()
    expect(reply.data?.updateTask?.title).toBe('From GraphQL')
    const rows = await pool.sql.unsafe('SELECT to_char("due" AT TIME ZONE \'UTC\', \'YYYY-MM-DD HH24:MI\') AS due FROM "tasks" WHERE "id" = $1', [id])
    expect(rows[0]?.due).toBe('2026-12-01 10:00')
  })

  it('refuses a blank required field on update and leaves the row alone', async () => {
    const reply = await ask(`mutation { updateTask(id: "${id}", data: { title: "  " }) { title } }`)
    expect(refusal(reply)).toEqual({ message: 'Validation failed: title: Required', code: 'INVALID_INPUT' })
    const rows = await pool.sql.unsafe('SELECT "title" FROM "tasks" WHERE "id" = $1', [id])
    expect(rows[0]?.title).toBe('From GraphQL')
  })

  it('stores a group sent as JSON text as an object and reads it back', async () => {
    const reply = await ask(`mutation { updateTask(id: "${id}", data: { seo: "{\\"metaTitle\\":\\"M\\"}" }) { seo { metaTitle } } }`)
    expect(reply.errors).toBeUndefined()
    expect(reply.data?.updateTask?.seo).toEqual({ metaTitle: 'M' })
    const rows = await pool.sql.unsafe('SELECT jsonb_typeof("seo") AS kind FROM "tasks" WHERE "id" = $1', [id])
    expect(rows[0]?.kind).toBe('object')
  })
})
