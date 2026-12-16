import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import supertest from 'supertest'
import { Window } from 'happy-dom'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig } from './db-helpers.js'

// The admin form posts '' for an empty input: an emptied optional number was saved
// as 0, a cleared date, select or relation kept its old value, and a required text
// accepted '' or spaces. REST bodies take '' and null the same way.

const TEST_DB = 'valence_blank_fields_integration_test'

const owners = collection({
  slug: 'owners',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  fields: [field.text({ name: 'name', required: true })]
})

const things = collection({
  slug: 'things',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  timestamps: true,
  fields: [
    field.text({ name: 'title', required: true }),
    field.number({ name: 'count', required: true }),
    field.number({ name: 'price' }),
    field.date({ name: 'due' }),
    field.select({ name: 'kind', options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }] }),
    field.relation({ name: 'owner', relationTo: 'owners' })
  ]
})

let pool: DbPool
let app: TestApp
let request: supertest.Agent
let ownerId = ''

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
  await pool.sql.unsafe(generateCreateTableSql(owners))
  await pool.sql.unsafe(generateCreateTableSql(things))
  const rows = await pool.sql`INSERT INTO "owners" ("name") VALUES ('Ann') RETURNING id`
  ownerId = String(rows[0]?.id)

  app = await startTestApp({ pool, collections: [owners, things], requireAuth: false })
  request = supertest.agent(app.server)
}, 30_000)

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
}, 15_000)

beforeEach(async () => {
  await pool.sql.unsafe('DELETE FROM "things"')
})

/** The fields a browser would submit for the admin form in `html`, in document order. */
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
      // A browser submits the first option when none is marked selected.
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

async function formFields (path: string): Promise<Array<[string, string]>> {
  const page = await request.get(path)
  expect(page.status).toBe(200)
  return browserFormFields(page.text)
}

function withValues (fields: Array<[string, string]>, values: Array<[string, string]>): string {
  const names = new Set(values.map(([name]) => name))
  return new URLSearchParams([...fields.filter(([name]) => !names.has(name)), ...values]).toString()
}

async function postForm (path: string, body: string): Promise<supertest.Response> {
  return request.post(path).set('Content-Type', 'application/x-www-form-urlencoded').send(body)
}

async function onlyRow (): Promise<Record<string, unknown>> {
  const rows = await pool.sql`SELECT * FROM "things"`
  expect(rows).toHaveLength(1)
  return rows[0] as Record<string, unknown>
}

async function seed (): Promise<string> {
  const res = await request.post('/api/things').set('Content-Type', 'application/json')
    .send({ title: 'Full', count: 3, price: 9, due: '2026-12-01', kind: 'b', owner: ownerId })
  expect(res.status).toBe(201)
  return String(res.body.id)
}

async function patch (id: string, body: Record<string, unknown>): Promise<supertest.Response> {
  return request.patch(`/api/things/${id}`).set('Content-Type', 'application/json').send(body)
}

describe('REST: blank values', () => {
  it('stores null for an optional number sent as "" or null, and keeps an explicit 0', async () => {
    const id = await seed()

    expect((await patch(id, { price: '' })).status).toBe(200)
    expect((await onlyRow()).price).toBeNull()

    await patch(id, { price: 4 })
    expect((await patch(id, { price: null })).status).toBe(200)
    expect((await onlyRow()).price).toBeNull()

    expect((await patch(id, { price: 0 })).status).toBe(200)
    expect(Number((await onlyRow()).price)).toBe(0)
  })

  it('clears an optional date, select and relation sent as ""', async () => {
    const id = await seed()

    const res = await patch(id, { due: '', kind: '', owner: '' })

    expect(res.status).toBe(200)
    const row = await onlyRow()
    expect(row.due).toBeNull()
    expect(row.kind).toBeNull()
    expect(row.owner).toBeNull()
  })

  it('refuses a blank required text or number with a field message', async () => {
    for (const title of ['', '   ']) {
      const res = await request.post('/api/things').set('Content-Type', 'application/json').send({ title, count: 1 })
      expect(res.status).toBe(400)
      expect(JSON.stringify(res.body)).toContain('title: Required')
    }
    const id = await seed()
    const res = await patch(id, { title: ' ', count: '' })
    expect(res.status).toBe(400)
    expect(JSON.stringify(res.body)).toContain('title: Required')
    expect(JSON.stringify(res.body)).toContain('count: Required')
    expect((await onlyRow()).title).toBe('Full')
  })
})

describe('admin form: blank values', () => {
  it('saves a new document with the optional fields left empty as nulls', async () => {
    const fields = await formFields('/admin/things/new')

    const res = await postForm('/admin/things/new', withValues(fields, [['title', 'New'], ['count', '0']]))

    expect(res.text).not.toContain('Validation failed')
    expect(res.status).toBe(302)
    const row = await onlyRow()
    expect(Number(row.count)).toBe(0)
    expect(row.price).toBeNull()
    expect(row.due).toBeNull()
    expect(row.kind).toBeNull()
    expect(row.owner).toBeNull()
  })

  it('clears every optional field emptied in the edit form', async () => {
    const id = await seed()
    const fields = await formFields(`/admin/things/${id}/edit`)
    expect(fields).toContainEqual(['kind', 'b'])

    const res = await postForm(`/admin/things/${id}/edit`,
      withValues(fields, [['price', ''], ['due', ''], ['kind', ''], ['owner', '']]))

    expect(res.text).not.toContain('Validation failed')
    expect(res.status).toBe(302)
    const row = await onlyRow()
    expect(row.price).toBeNull()
    expect(row.due).toBeNull()
    expect(row.kind).toBeNull()
    expect(row.owner).toBeNull()
    expect(row.title).toBe('Full')
  })

  it('leaves an untouched edit form as it was', async () => {
    const id = await seed()
    const before = await onlyRow()
    const fields = await formFields(`/admin/things/${id}/edit`)

    const res = await postForm(`/admin/things/${id}/edit`, withValues(fields, []))

    expect(res.status).toBe(302)
    const after = await onlyRow()
    for (const key of ['title', 'count', 'price', 'kind', 'owner']) {
      expect(String(after[key])).toBe(String(before[key]))
    }
    expect(new Date(String(after.due)).getTime()).toBe(new Date(String(before.due)).getTime())
  })

  it('refuses a required text of spaces with a field message and keeps the stored title', async () => {
    const id = await seed()
    const fields = await formFields(`/admin/things/${id}/edit`)

    const res = await postForm(`/admin/things/${id}/edit`, withValues(fields, [['title', '   ']]))

    expect(res.status).toBe(400)
    expect(res.text).toContain('title: Required')
    expect((await onlyRow()).title).toBe('Full')
  })
})
