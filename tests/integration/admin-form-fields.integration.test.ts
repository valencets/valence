import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import supertest from 'supertest'
import { Window } from 'happy-dom'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import type { DocumentData } from '@valencets/cms'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// #389: the admin form posts strings, one value per key, and group children as
// top-level inputs, so array, blocks, multiselect and group fields could not be saved.

const TEST_DB = 'valence_admin_form_fields_integration_test'

const things = collection({
  slug: 'things',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  timestamps: true,
  fields: [
    field.text({ name: 'title', required: true }),
    field.array({ name: 'items', fields: [field.text({ name: 'label' })] }),
    field.blocks({ name: 'content', blocks: [{ slug: 'hero', fields: [field.text({ name: 'heading' })] }] }),
    field.multiselect({
      name: 'tags',
      options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }, { label: 'C', value: 'c' }]
    }),
    field.group({ name: 'seo', fields: [field.text({ name: 'metaTitle' }), field.text({ name: 'metaDescription' })] })
  ]
})

let pool: DbPool
let app: TestApp
let request: supertest.Agent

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
  await pool.sql.unsafe(generateCreateTableSql(things))

  app = await startTestApp({ pool, collections: [things], requireAuth: false })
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
      for (const opt of el.querySelectorAll('option')) {
        if (opt.hasAttribute('selected')) pairs.push([name, opt.getAttribute('value') ?? ''])
      }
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

async function formPage (path: string): Promise<{ readonly html: string, readonly fields: Array<[string, string]> }> {
  const page = await request.get(path)
  expect(page.status).toBe(200)
  return { html: page.text, fields: browserFormFields(page.text) }
}

/** Replaces (or appends) the values of the named fields, keeping everything else the form sends. */
function withValues (fields: Array<[string, string]>, values: Array<[string, string]>): string {
  const names = new Set(values.map(([name]) => name))
  const kept = fields.filter(([name]) => !names.has(name))
  return new URLSearchParams([...kept, ...values]).toString()
}

async function postForm (path: string, body: string): Promise<supertest.Response> {
  return request.post(path).set('Content-Type', 'application/x-www-form-urlencoded').send(body)
}

async function onlyRow (): Promise<Record<string, unknown>> {
  const rows = await pool.sql`SELECT * FROM "things"`
  expect(rows).toHaveLength(1)
  return rows[0] as Record<string, unknown>
}

describe('admin form saves array, blocks, multiselect and group fields (#389)', () => {
  it('creates a document from the form as rendered, with only the title filled in', async () => {
    const { fields } = await formPage('/admin/things/new')

    const res = await postForm('/admin/things/new', withValues(fields, [['title', 'Plain']]))

    expect(res.text).not.toContain('Validation failed')
    expect(res.status).toBe(302)
    const row = await onlyRow()
    expect(row.title).toBe('Plain')
    expect(row.items).toEqual([])
    expect(row.content).toEqual([])
    expect(row.tags).toEqual([])
  })

  it('saves two multiselect values', async () => {
    const { fields } = await formPage('/admin/things/new')

    const res = await postForm('/admin/things/new', withValues(fields, [['title', 'Tagged'], ['tags', 'a'], ['tags', 'c']]))

    expect(res.status).toBe(302)
    expect((await onlyRow()).tags).toEqual(['a', 'c'])
  })

  it('saves blocks as the JSON blocks-client writes', async () => {
    const { fields } = await formPage('/admin/things/new')
    const blocks = JSON.stringify([{ blockType: 'hero', heading: 'Welcome' }])

    const res = await postForm('/admin/things/new', withValues(fields, [['title', 'Blocks'], ['content', blocks]]))

    expect(res.status).toBe(302)
    expect((await onlyRow()).content).toEqual([{ blockType: 'hero', heading: 'Welcome' }])
  })

  it('saves array rows posted as JSON', async () => {
    const { fields } = await formPage('/admin/things/new')
    const items = JSON.stringify([{ label: 'one' }, { label: 'two' }])

    const res = await postForm('/admin/things/new', withValues(fields, [['title', 'Rows'], ['items', items]]))

    expect(res.status).toBe(302)
    expect((await onlyRow()).items).toEqual([{ label: 'one' }, { label: 'two' }])
  })

  it('builds the group from the inputs its fieldset renders', async () => {
    const { html, fields } = await formPage('/admin/things/new')
    const groupInputs = fields.map(([name]) => name).filter(name => name.startsWith('seo'))
    expect(groupInputs.length, `group inputs in:\n${html}`).toBe(2)
    const [metaTitle = '', metaDescription = ''] = groupInputs

    const res = await postForm('/admin/things/new', withValues(fields, [['title', 'Grouped'], [metaTitle, 'Meta'], [metaDescription, 'Desc']]))

    expect(res.status).toBe(302)
    expect((await onlyRow()).seo).toEqual({ metaTitle: 'Meta', metaDescription: 'Desc' })
  })

  it('rejects an array value that is not JSON instead of storing it', async () => {
    const { fields } = await formPage('/admin/things/new')

    const res = await postForm('/admin/things/new', withValues(fields, [['title', 'Broken'], ['items', 'not json']]))

    expect(res.status).toBe(400)
    expect(res.text).toContain('Validation failed')
    const rows = await pool.sql`SELECT * FROM "things"`
    expect(rows).toHaveLength(0)
  })

  it('an edit form posted back unchanged keeps every value', async () => {
    const created = await app.cms.api.create({
      collection: 'things',
      data: {
        title: 'Full',
        items: [{ label: 'one' }],
        content: [{ blockType: 'hero', heading: 'Hi' }],
        tags: ['b', 'c'],
        seo: { metaTitle: 'M', metaDescription: 'D' }
      } as unknown as DocumentData
    })
    expect(created.isOk()).toBe(true)
    const id = String((await onlyRow()).id)

    const { fields } = await formPage(`/admin/things/${id}/edit`)
    const res = await postForm(`/admin/things/${id}/edit`, withValues(fields, []))

    expect(res.text).not.toContain('Validation failed')
    expect(res.status).toBe(302)
    const row = await onlyRow()
    expect(row.title).toBe('Full')
    expect(row.items).toEqual([{ label: 'one' }])
    expect(row.content).toEqual([{ blockType: 'hero', heading: 'Hi' }])
    expect(row.tags).toEqual(['b', 'c'])
    expect(row.seo).toEqual({ metaTitle: 'M', metaDescription: 'D' })
  })

  it('an edit can clear every multiselect value', async () => {
    const created = await app.cms.api.create({
      collection: 'things',
      data: { title: 'Clear', tags: ['a'] }
    })
    expect(created.isOk()).toBe(true)
    const id = String((await onlyRow()).id)

    const { fields } = await formPage(`/admin/things/${id}/edit`)
    const unselected = fields.filter(([name, value]) => !(name === 'tags' && value === 'a'))
    const res = await postForm(`/admin/things/${id}/edit`, withValues(unselected, []))

    expect(res.status).toBe(302)
    expect((await onlyRow()).tags).toEqual([])
  })

  it('a stored multiselect value that is no longer an option is shown, refused on an unchanged save, and dropped only when deselected', async () => {
    // Written past the Local API, which refuses a value that is not an option, as an option
    // dropped from the config after the row was saved would leave it
    await pool.sql.unsafe('INSERT INTO "things" ("title", "tags") VALUES ($1, $2::text::jsonb)', ['Stale', JSON.stringify(['b', 'gone'])])
    const stored = await onlyRow()
    const id = String(stored.id)

    const { html, fields } = await formPage(`/admin/things/${id}/edit`)
    expect(html).toContain('gone (not an option)')
    const unchanged = await postForm(`/admin/things/${id}/edit`, withValues(fields, []))
    expect(unchanged.status).toBe(400)
    // The refusal names the stale option; any re-rendered form contains name="tags", so check the message
    expect(unchanged.text).toContain('Validation failed: tags.0: Invalid option: expected one of &quot;a&quot;|&quot;b&quot;|&quot;c&quot;')
    expect((await onlyRow()).tags).toEqual(stored.tags)

    // A fresh page: the refused post used up the form's CSRF token
    const again = await formPage(`/admin/things/${id}/edit`)
    const deselected = again.fields.filter(([name, value]) => !(name === 'tags' && value === 'gone'))
    const res = await postForm(`/admin/things/${id}/edit`, withValues(deselected, []))
    expect(res.status).toBe(302)
    expect((await onlyRow()).tags).toEqual(['b'])
  })
})
