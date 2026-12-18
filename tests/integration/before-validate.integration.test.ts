import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import supertest from 'supertest'
import { Window } from 'happy-dom'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import type { HookArgs, HookData } from '@valencets/cms'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// The README's slug example: a beforeValidate hook fills a required field. The REST API and the
// admin used to validate the body first, so a request without the field was refused before the
// hook could run. Now every write path runs beforeValidate once, before validation.

const TEST_DB = 'valence_before_validate_integration_test'

const calls = { collection: 0, field: 0 }

function slugify (text: string): string {
  return text.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

// Fills `slug` from `title` when the caller left it out or empty, as the README shows.
function fillSlug ({ data }: HookArgs): HookData {
  calls.collection++
  const title = data.title
  const slug = data.slug
  if ((slug === undefined || slug === '') && typeof title === 'string') return { ...data, slug: slugify(title) }
  return data
}

// Fills `position` when it is missing or blank: a required number the form sends as ''.
function fillPosition ({ data }: HookArgs): HookData {
  calls.field++
  const position = data.position
  return position === undefined || position === '' || position === null ? { ...data, position: 1 } : data
}

function rejectBlocked ({ data }: HookArgs): Promise<HookData | undefined> {
  return data.title === 'blocked'
    ? Promise.reject(new Error('Titles may not be "blocked"'))
    : Promise.resolve(undefined)
}

const fields = [
  field.text({ name: 'title', required: true }),
  field.text({ name: 'slug', required: true }),
  field.number({ name: 'position', required: true, hooks: { beforeValidate: [fillPosition] } })
]
const access = { read: () => true, create: () => true, update: () => true, delete: () => true }

const posts = collection({
  slug: 'posts',
  access,
  timestamps: true,
  fields,
  hooks: { beforeValidate: [fillSlug, rejectBlocked] }
})

const pages = collection({
  slug: 'pages',
  access,
  timestamps: true,
  versions: { drafts: true },
  fields,
  hooks: { beforeValidate: [fillSlug] }
})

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
  await pool.sql.unsafe(generateCreateTableSql(posts))
  await pool.sql.unsafe(generateCreateTableSql(pages))

  app = await startTestApp({ pool, collections: [posts, pages], requireAuth: false })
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
  await pool.sql.unsafe('DELETE FROM "posts"')
  await pool.sql.unsafe('DELETE FROM "pages"')
  calls.collection = 0
  calls.field = 0
})

interface StoredRow { readonly title: string, readonly slug: string, readonly position: number }

async function stored (table: 'posts' | 'pages', id: string): Promise<StoredRow | undefined> {
  const rows = await pool.sql.unsafe(`SELECT title, slug, position FROM "${table}" WHERE id = $1`, [id])
  const row = rows[0]
  return row === undefined ? undefined : { title: row.title, slug: row.slug, position: Number(row.position) }
}

async function seedPost (title: string, slug: string): Promise<string> {
  const rows = await pool.sql`INSERT INTO "posts" (title, slug, position) VALUES (${title}, ${slug}, 5) RETURNING id`
  return String(rows[0]?.id)
}

/** The fields a browser would submit for the admin form in `html`, plus the autosave endpoint. */
function renderedForm (html: string): { readonly action: string, readonly autosave: string | null, readonly fields: Array<[string, string]> } {
  const window = new Window()
  window.document.body.innerHTML = html
  const form = window.document.querySelector('form.admin-form')
  const pairs: Array<[string, string]> = []
  for (const el of form?.querySelectorAll('input[name], textarea[name], select[name]') ?? []) {
    const type = el.getAttribute('type') ?? 'text'
    if (type === 'file' || type === 'submit') continue
    if (type === 'checkbox' && !el.hasAttribute('checked')) continue
    const value = el.tagName === 'TEXTAREA' ? (el.textContent ?? '') : (el.getAttribute('value') ?? '')
    pairs.push([el.getAttribute('name') ?? '', value])
  }
  const autosave = window.document.querySelector('val-autosave')?.getAttribute('endpoint') ?? null
  return { action: form?.getAttribute('action') ?? '', autosave, fields: pairs }
}

function withValues (fields: Array<[string, string]>, values: Array<[string, string]>): string {
  const names = new Set(values.map(([name]) => name))
  return new URLSearchParams([...fields.filter(([name]) => !names.has(name)), ...values]).toString()
}

describe('beforeValidate runs before validation, once, on every write path', () => {
  it('REST create: the hook fills a required field the body left out', async () => {
    const res = await request.post('/api/posts').set('Content-Type', 'application/json').send({ title: 'Hello World' })

    expect(res.body.error).toBeUndefined()
    expect(res.status).toBe(201)
    expect(await stored('posts', res.body.id)).toEqual({ title: 'Hello World', slug: 'hello-world', position: 1 })
    expect(calls).toEqual({ collection: 1, field: 1 })
  })

  it('REST create: what the hook returns is validated', async () => {
    const res = await request.post('/api/posts').set('Content-Type', 'application/json').send({ slug: 'no-title' })

    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/title/)
    expect(await pool.sql`SELECT 1 FROM "posts"`).toHaveLength(0)
  })

  it('REST create: a hook that rejects fails the request with its message and writes nothing', async () => {
    const res = await request.post('/api/posts').set('Content-Type', 'application/json').send({ title: 'blocked' })

    expect(res.status).toBe(400)
    expect(res.body.error).toContain('Titles may not be "blocked"')
    expect(await pool.sql`SELECT 1 FROM "posts"`).toHaveLength(0)
  })

  it('REST update: the hook runs once and its output is written', async () => {
    const id = await seedPost('Old', 'old')

    const res = await request.patch(`/api/posts/${id}`).set('Content-Type', 'application/json').send({ title: 'New Title', slug: '' })

    expect(res.status).toBe(200)
    expect(await stored('posts', id)).toEqual({ title: 'New Title', slug: 'new-title', position: 1 })
    expect(calls).toEqual({ collection: 1, field: 1 })
  })

  it('Local API create: the hook fills the required field, once', async () => {
    const result = await app.cms.api.create({ collection: 'posts', data: { title: 'Local One' } })

    expect(result.isOk()).toBe(true)
    const id = String(result.isOk() ? result.value.id : '')
    expect(await stored('posts', id)).toEqual({ title: 'Local One', slug: 'local-one', position: 1 })
    expect(calls).toEqual({ collection: 1, field: 1 })
  })

  it('admin create: the form as rendered, with only a title, saves', async () => {
    const form = renderedForm((await request.get('/admin/posts/new')).text)

    const res = await request.post(form.action).type('form').send(withValues(form.fields, [['title', 'From The Form']]))

    expect(res.status).toBe(302)
    const rows = await pool.sql`SELECT id FROM "posts"`
    expect(rows).toHaveLength(1)
    expect(await stored('posts', String(rows[0]?.id))).toEqual({ title: 'From The Form', slug: 'from-the-form', position: 1 })
    expect(calls).toEqual({ collection: 1, field: 1 })
  })

  it('admin edit: a cleared required field is filled by the hook', async () => {
    const id = await seedPost('Kept', 'kept')
    const form = renderedForm((await request.get(`/admin/posts/${id}/edit`)).text)

    const res = await request.post(form.action).type('form')
      .send(withValues(form.fields, [['title', 'Edited Title'], ['slug', ''], ['position', '']]))

    expect(res.status).toBe(302)
    expect(await stored('posts', id)).toEqual({ title: 'Edited Title', slug: 'edited-title', position: 1 })
    expect(calls).toEqual({ collection: 1, field: 1 })
  })

  it('admin autosave: the hook runs once on the draft', async () => {
    const created = await app.cms.api.create({ collection: 'pages', data: { title: 'Draft', slug: 'draft', position: 3 }, draft: true })
    const id = String(created.isOk() ? created.value.id : '')
    const form = renderedForm((await request.get(`/admin/pages/${id}/edit`)).text)
    expect(form.autosave).not.toBeNull()
    calls.collection = 0
    calls.field = 0

    const res = await request.post(form.autosave ?? '').type('form')
      .send(withValues(form.fields, [['title', 'Draft Two'], ['slug', '']]))

    expect(res.status).toBe(200)
    expect(await stored('pages', id)).toEqual({ title: 'Draft Two', slug: 'draft-two', position: 3 })
    expect(calls).toEqual({ collection: 1, field: 1 })
  })
})
