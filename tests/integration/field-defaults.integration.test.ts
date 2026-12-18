import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import supertest from 'supertest'
import { Window } from 'happy-dom'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import type { HookArgs, HookData } from '@valencets/cms'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import { createGraphQLRoutes } from '@valencets/graphql'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig } from './db-helpers.js'

// `defaultValue` was read by nothing: a create that left a field out stored NULL, or
// failed the NOT NULL of a required column, and the admin new form started empty.
// A default fills a field the create leaves out; a value given, null or '', is kept.

const TEST_DB = 'valence_field_defaults_integration_test'

const members = collection({
  slug: 'members',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  timestamps: true,
  fields: [
    field.text({ name: 'name', required: true }),
    field.select({ name: 'role', required: true, defaultValue: 'editor', options: [{ label: 'Admin', value: 'admin' }, { label: 'Editor', value: 'editor' }] }),
    field.number({ name: 'seats', defaultValue: 20 }),
    field.boolean({ name: 'active', defaultValue: true }),
    field.text({ name: 'note', defaultValue: 'none yet' })
  ]
})

const notices = collection({
  slug: 'notices',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  versions: { drafts: true },
  fields: [
    field.text({ name: 'title', required: true }),
    field.select({ name: 'level', required: true, defaultValue: 'normal', options: [{ label: 'Normal', value: 'normal' }, { label: 'High', value: 'high' }] })
  ]
})

// `code` has a condition that is never met: once the form re-renders its fields (htmx, on any
// change) it is gone and the post leaves it out. The hook must still see its default.
function labelFromCode ({ data }: HookArgs): HookData {
  return { ...data, label: `${String(data.title)}-${String(data.code)}` }
}

const tagged = collection({
  slug: 'tagged',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  fields: [
    field.text({ name: 'title', required: true }),
    field.text({ name: 'code', defaultValue: 'X1', condition: () => false }),
    field.text({ name: 'label' })
  ],
  hooks: { beforeValidate: [labelFromCode] }
})

// `tier` may not be set by a create: the caller's value is dropped and the default stands in
const plans = collection({
  slug: 'plans',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  fields: [
    field.text({ name: 'title', required: true }),
    field.text({ name: 'tier', defaultValue: 'free', access: { create: () => false } })
  ]
})

let pool: DbPool
let app: TestApp
let request: supertest.Agent
let gqlServer: Server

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
  await pool.sql.unsafe(generateCreateTableSql(members))
  await pool.sql.unsafe(generateCreateTableSql(notices))
  await pool.sql.unsafe(generateCreateTableSql(tagged))
  await pool.sql.unsafe(generateCreateTableSql(plans))

  app = await startTestApp({ pool, collections: [members, notices, tagged, plans], requireAuth: false })
  request = supertest.agent(app.server)
  const gql = createGraphQLRoutes(app.cms).get('/graphql')
  gqlServer = createServer((req, res) => { gql?.POST?.(req, res, {})?.catch(() => res.end()) })
}, 30_000)

afterAll(async () => {
  gqlServer.close()
  await app.close()
  await closePool(pool)
  const adminSql = createAdminSql()
  await adminSql`
    SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = ${TEST_DB} AND pid <> pg_backend_pid()
  `
  await adminSql.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`)
  await adminSql.end()
}, 15_000)

beforeEach(async () => {
  await pool.sql.unsafe('DELETE FROM "members"')
  await pool.sql.unsafe('DELETE FROM "notices"')
  await pool.sql.unsafe('DELETE FROM "tagged"')
  await pool.sql.unsafe('DELETE FROM "plans"')
})

async function onlyMember (): Promise<Record<string, unknown>> {
  const rows = await pool.sql`SELECT * FROM "members"`
  expect(rows).toHaveLength(1)
  return rows[0] as Record<string, unknown>
}

function expectDefaults (row: Record<string, unknown>): void {
  expect(row.role).toBe('editor')
  expect(Number(row.seats)).toBe(20)
  expect(row.active).toBe(true)
  expect(row.note).toBe('none yet')
}

async function postJson (path: string, body: Record<string, unknown>): Promise<supertest.Response> {
  return request.post(path).set('Content-Type', 'application/json').send(body)
}

/** The fields a browser would submit for the admin form in `html`. */
function browserFormFields (html: string): Array<[string, string]> {
  const window = new Window()
  window.document.body.innerHTML = html
  const form = window.document.querySelector('form.admin-form')
  const pairs: Array<[string, string]> = []
  if (form === null) return pairs
  for (const el of form.querySelectorAll('input[name], textarea[name], select[name]')) {
    const name = el.getAttribute('name') ?? ''
    if (el.tagName === 'SELECT') {
      const options = [...el.querySelectorAll('option')]
      const chosen = options.find(o => o.hasAttribute('selected')) ?? options[0]
      if (chosen !== undefined) pairs.push([name, chosen.getAttribute('value') ?? ''])
      continue
    }
    if (el.tagName === 'TEXTAREA') {
      pairs.push([name, el.textContent ?? ''])
      continue
    }
    const type = el.getAttribute('type') ?? 'text'
    if (type === 'file' || type === 'submit') continue
    if (type === 'checkbox' && !el.hasAttribute('checked')) continue
    pairs.push([name, el.getAttribute('value') ?? ''])
  }
  return pairs
}

function withValues (fields: Array<[string, string]>, values: Array<[string, string]>): string {
  const names = new Set(values.map(([name]) => name))
  return new URLSearchParams([...fields.filter(([name]) => !names.has(name)), ...values]).toString()
}

describe('REST create', () => {
  it('fills every field the body leaves out, including a required one', async () => {
    const res = await postJson('/api/members', { name: 'Ann' })

    expect(res.status).toBe(201)
    expect(res.body.role).toBe('editor')
    expectDefaults(await onlyMember())
  })

  it('keeps a value the body gives: null, false and "" are not replaced by the default', async () => {
    const res = await postJson('/api/members', { name: 'Ann', seats: null, active: false, note: '' })

    expect(res.status).toBe(201)
    const row = await onlyMember()
    expect(row.seats).toBeNull()
    expect(row.active).toBe(false)
    expect(row.note).not.toBe('none yet')
    expect(row.role).toBe('editor')
  })

  it('keeps null on an optional boolean that has a default', async () => {
    const res = await postJson('/api/members', { name: 'Ann', active: null })

    expect(res.status).toBe(201)
    expect((await onlyMember()).active).toBeNull()
  })

  it('still refuses a blank required field that has a default', async () => {
    const res = await postJson('/api/members', { name: 'Ann', role: '' })

    expect(res.status).toBe(400)
    expect(JSON.stringify(res.body)).toContain('role')
    expect(await pool.sql`SELECT 1 FROM "members"`).toHaveLength(0)
  })

  it('fills defaults on a draft create too', async () => {
    const res = await postJson('/api/notices?draft=true', { title: 'Heads up' })

    expect(res.status).toBe(201)
    const rows = await pool.sql`SELECT level, _status FROM "notices"`
    expect(rows[0]?.level).toBe('normal')
    expect(rows[0]?._status).toBe('draft')
  })

  it('never puts a default back on update', async () => {
    const created = await postJson('/api/members', { name: 'Ann', seats: null })
    expect(created.status).toBe(201)

    const res = await request.patch(`/api/members/${String(created.body.id)}`)
      .set('Content-Type', 'application/json').send({ name: 'Bea' })

    expect(res.status).toBe(200)
    const row = await onlyMember()
    expect(row.name).toBe('Bea')
    expect(row.seats).toBeNull()
  })
})

describe('Local API and GraphQL create', () => {
  it('Local API create fills the defaults', async () => {
    const result = await app.cms.api.create({ collection: 'members', data: { name: 'Ann' } })

    expect(result.isOk()).toBe(true)
    expectDefaults(await onlyMember())
  })

  it('GraphQL create may leave out a required field with a default', async () => {
    const res = await supertest(gqlServer).post('/graphql').set('Content-Type', 'application/json')
      .send({ query: 'mutation { createMember(data: { name: "Ann" }) { id role } }' })

    expect(res.status).toBe(200)
    expect(res.body.errors).toBeUndefined()
    expect(res.body.data.createMember.role).toBe('editor')
    expectDefaults(await onlyMember())
  })
})

describe('a field a create may not set', () => {
  it('gets its default on a Local API create', async () => {
    const result = await app.cms.api.create({ collection: 'plans', data: { title: 'Starter' } })

    expect(result.isOk()).toBe(true)
    const rows = await pool.sql`SELECT tier FROM "plans"`
    expect(rows[0]?.tier).toBe('free')
  })

  it('gets its default, not the value sent, on a REST create', async () => {
    const res = await postJson('/api/plans', { title: 'Starter', tier: 'gold' })

    expect(res.status).toBe(201)
    const rows = await pool.sql`SELECT tier FROM "plans"`
    expect(rows[0]?.tier).toBe('free')
  })
})

describe('admin new form', () => {
  it('starts with the defaults and saves them when left as they are', async () => {
    const page = await request.get('/admin/members/new')
    expect(page.status).toBe(200)
    const fields = browserFormFields(page.text)
    expect(fields).toContainEqual(['role', 'editor'])
    expect(fields).toContainEqual(['seats', '20'])
    expect(fields).toContainEqual(['active', 'true'])
    expect(fields).toContainEqual(['note', 'none yet'])

    const res = await request.post('/admin/members/new').set('Content-Type', 'application/x-www-form-urlencoded')
      .send(withValues(fields, [['name', 'Ann']]))

    expect(res.text).not.toContain('Validation failed')
    expect(res.status).toBe(302)
    expectDefaults(await onlyMember())
  })

  it('stores no value for a default the editor cleared', async () => {
    const fields = browserFormFields((await request.get('/admin/members/new')).text)

    const res = await request.post('/admin/members/new').set('Content-Type', 'application/x-www-form-urlencoded')
      .send(withValues(fields.filter(([n, v]) => !(n === 'active' && v === 'true')), [['name', 'Ann'], ['seats', '']]))

    expect(res.status).toBe(302)
    const row = await onlyMember()
    expect(row.seats).toBeNull()
    expect(row.active).toBe(false)
  })

  it('fills a field the form does not show before the beforeValidate hooks run', async () => {
    const fields = browserFormFields((await request.get('/admin/tagged/new')).text)
      .filter(([name]) => name !== 'code')

    const res = await request.post('/admin/tagged/new').set('Content-Type', 'application/x-www-form-urlencoded')
      .send(withValues(fields, [['title', 'T']]))

    expect(res.status).toBe(302)
    const rows = await pool.sql`SELECT code, label FROM "tagged"`
    expect(rows[0]?.code).toBe('X1')
    expect(rows[0]?.label).toBe('T-X1')
  })
})
