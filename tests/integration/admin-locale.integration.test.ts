import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import supertest from 'supertest'
import { Window } from 'happy-dom'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// The admin never received the CMS localization setting, so a localized collection had no
// locale selector or tabs, showed its JSONB values raw and could not save them.

const TEST_DB = 'valence_admin_locale_integration_test'

const pages = collection({
  slug: 'pages',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  timestamps: true,
  versions: { drafts: true },
  fields: [
    field.text({ name: 'title', required: true, localized: true }),
    field.text({ name: 'slug', required: true })
  ]
})

// Every localized field sits inside a layout (row, tabs): the layout has no column, its
// children do, and they must be treated exactly like top-level localized fields.
const notes = collection({
  slug: 'notes',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  timestamps: true,
  fields: [
    field.row({ name: 'meta', fields: [field.text({ name: 'heading', required: true, localized: true }), field.text({ name: 'code', required: true })] }),
    field.tabs({ name: 'sections', tabs: [{ label: 'Body', fields: [field.textarea({ name: 'summary', localized: true })] }] })
  ]
})

// What the create and update hooks saw for the localized title, in call order
const seenTitles: unknown[] = []
const recordTitle = ({ data }: { data: { readonly [key: string]: unknown } }): undefined => {
  if ('title' in data) seenTitles.push(data.title)
  return undefined
}

const hooked = collection({
  slug: 'hooked',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  hooks: { beforeValidate: [recordTitle] },
  fields: [
    field.text({ name: 'title', required: true, localized: true, hooks: { beforeChange: [recordTitle] } })
  ]
})

const localization = {
  defaultLocale: 'en',
  locales: [{ code: 'en', label: 'English' }, { code: 'es', label: 'Español' }]
}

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
  await pool.sql.unsafe(generateCreateTableSql(pages, true))
  await pool.sql.unsafe(generateCreateTableSql(notes, true))
  await pool.sql.unsafe(generateCreateTableSql(hooked, true))

  app = await startTestApp({ pool, collections: [pages, notes, hooked], requireAuth: false, localization })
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
  await pool.sql.unsafe('DELETE FROM "pages"')
  await pool.sql.unsafe('DELETE FROM "notes"')
})

async function seed (title: Record<string, string>, slug: string, status: 'draft' | 'published' = 'published'): Promise<string> {
  const rows = await pool.sql.unsafe(
    'INSERT INTO "pages" ("title", "slug", "_status") VALUES ($1::text::jsonb, $2, $3) RETURNING "id"',
    [JSON.stringify(title), slug, status]
  )
  return String((rows[0] as { id: string }).id)
}

async function titleOf (id: string): Promise<unknown> {
  const rows = await pool.sql`SELECT "title" FROM "pages" WHERE "id" = ${id}`
  return (rows[0] as { title: unknown }).title
}

interface RenderedForm {
  readonly action: string
  readonly fields: Array<[string, string]>
  readonly autosave: string | null
}

/** The admin form in `html` as a browser would submit it: its action and its fields in order. */
function renderedForm (html: string): RenderedForm {
  const window = new Window()
  window.document.body.innerHTML = html
  const form = window.document.querySelector('form.admin-form')
  const fields: Array<[string, string]> = []
  for (const el of form?.querySelectorAll('input[name], textarea[name]') ?? []) {
    const type = el.getAttribute('type') ?? 'text'
    if (type === 'submit' || type === 'file') continue
    fields.push([el.getAttribute('name') ?? '', el.tagName === 'TEXTAREA' ? (el.textContent ?? '') : (el.getAttribute('value') ?? '')])
  }
  const autosave = window.document.querySelector('val-autosave')?.getAttribute('endpoint') ?? null
  return { action: form?.getAttribute('action') ?? '', fields, autosave }
}

function withValues (fields: Array<[string, string]>, values: Array<[string, string]>): string {
  const names = new Set(values.map(([name]) => name))
  return new URLSearchParams([...fields.filter(([name]) => !names.has(name)), ...values]).toString()
}

function inputValue (html: string, name: string): string | null {
  const fields = renderedForm(html).fields
  return fields.find(([n]) => n === name)?.[1] ?? null
}

function textOf (html: string, selector: string): readonly string[] {
  const window = new Window()
  window.document.body.innerHTML = html
  return [...window.document.querySelectorAll(selector)].map(el => (el.textContent ?? '').trim())
}

describe('admin localization', () => {
  it('the list shows a locale selector and each title in the chosen locale', async () => {
    await seed({ en: 'Hello', es: 'Hola' }, 'hello')
    await seed({ en: 'Only English' }, 'only-en')

    const en = await request.get('/admin/pages')
    expect(en.status).toBe(200)
    expect(en.text).toContain('locale-selector')
    expect(textOf(en.text, '.locale-selector option[selected]')).toEqual(['English'])
    const enCells = textOf(en.text, 'td').join('|')
    expect(enCells).toContain('Hello')
    expect(enCells).not.toContain('{')

    const es = await request.get('/admin/pages?locale=es')
    expect(textOf(es.text, '.locale-selector option[selected]')).toEqual(['Español'])
    const esCells = textOf(es.text, 'td').join('|')
    expect(esCells).toContain('Hola')
    // An untranslated title falls back to the default locale rather than a blank cell
    expect(esCells).toContain('Only English')
  })

  it('the edit form has locale tabs and shows the value for the chosen locale', async () => {
    const id = await seed({ en: 'Hello', es: 'Hola' }, 'hello')

    const en = await request.get(`/admin/pages/${id}/edit`)
    expect(en.status).toBe(200)
    expect(textOf(en.text, '.locale-tabs a')).toEqual(['English', 'Español'])
    expect(textOf(en.text, '.locale-tab-active')).toEqual(['English'])
    expect(inputValue(en.text, 'title')).toBe('Hello')

    const es = await request.get(`/admin/pages/${id}/edit?locale=es`)
    expect(textOf(es.text, '.locale-tab-active')).toEqual(['Español'])
    expect(inputValue(es.text, 'title')).toBe('Hola')
  })

  it('saving the Spanish form changes the Spanish title and keeps the English one', async () => {
    const id = await seed({ en: 'Hello', es: 'Hola' }, 'hello')
    const form = renderedForm((await request.get(`/admin/pages/${id}/edit?locale=es`)).text)

    const res = await request.post(form.action).type('form')
      .send(withValues(form.fields, [['title', 'Hola de nuevo'], ['_action', 'publish']]))

    expect(res.text).not.toContain('Error')
    expect(res.status).toBe(302)
    expect(await titleOf(id)).toEqual({ en: 'Hello', es: 'Hola de nuevo' })
  })

  it('saving the default-locale form posted back unchanged keeps every translation', async () => {
    const id = await seed({ en: 'Hello', es: 'Hola' }, 'hello')
    const form = renderedForm((await request.get(`/admin/pages/${id}/edit`)).text)

    const res = await request.post(form.action).type('form').send(withValues(form.fields, [['_action', 'publish']]))

    expect(res.status).toBe(302)
    expect(await titleOf(id)).toEqual({ en: 'Hello', es: 'Hola' })
  })

  // A draft: a published document shows no autosave and refuses one with 409.
  it('autosave from the Spanish form writes the Spanish title only', async () => {
    const id = await seed({ en: 'Hello', es: 'Hola' }, 'hello', 'draft')
    const form = renderedForm((await request.get(`/admin/pages/${id}/edit?locale=es`)).text)
    expect(form.autosave).not.toBeNull()

    const res = await request.post(form.autosave ?? '').type('form').send(withValues(form.fields, [['title', 'Borrador']]))

    expect(res.status).toBe(200)
    expect(await titleOf(id)).toEqual({ en: 'Hello', es: 'Borrador' })
  })

  it('a new document is stored under the locale it was written in', async () => {
    const form = renderedForm((await request.get('/admin/pages/new?locale=es')).text)

    const res = await request.post(form.action).type('form')
      .send(withValues(form.fields, [['title', 'Nueva'], ['slug', 'nueva'], ['_action', 'publish']]))

    expect(res.status).toBe(302)
    const rows = await pool.sql`SELECT "title" FROM "pages"`
    expect(rows.map(r => (r as { title: unknown }).title)).toEqual([{ es: 'Nueva' }])
  })

  it('a rejected save renders the form again for the same locale', async () => {
    const id = await seed({ en: 'Hello', es: 'Hola' }, 'hello')
    const form = renderedForm((await request.get(`/admin/pages/${id}/edit?locale=es`)).text)
    const stale = form.fields.map(([n, v]): [string, string] => n === '_csrf' ? [n, 'not-a-token'] : [n, v])

    const res = await request.post(form.action).type('form').send(withValues(stale, [['title', 'Intento']]))

    expect(res.status).toBe(403)
    expect(textOf(res.text, '.locale-tab-active')).toEqual(['Español'])
    expect(renderedForm(res.text).action).toBe(form.action)
  })

  it('sorting the admin list by a localized column keeps its rows, ordered in the chosen locale', async () => {
    await seed({ en: 'Banana', es: 'Plátano' }, 'banana')
    await seed({ en: 'Apple', es: 'Manzana' }, 'apple')
    await seed({ en: 'Cherry' }, 'cherry')

    const res = await request.get('/admin/pages?locale=es&sort=title&dir=asc')

    expect(res.status).toBe(200)
    const cells = textOf(res.text, 'td').join('|')
    // Spanish order, with the untranslated row sorted by its English fallback
    expect(cells.indexOf('Cherry')).toBeGreaterThan(-1)
    expect(cells.indexOf('Cherry')).toBeLessThan(cells.indexOf('Manzana'))
    expect(cells.indexOf('Manzana')).toBeLessThan(cells.indexOf('Plátano'))
  })

  it('REST ?locale=es&sort=title returns 200 sorted by the Spanish title', async () => {
    await seed({ en: 'Banana', es: 'Plátano' }, 'banana')
    await seed({ en: 'Apple', es: 'Manzana' }, 'apple')
    await seed({ en: 'Cherry' }, 'cherry')

    const asc = await request.get('/api/pages?locale=es&sort=title&dir=asc')
    expect(asc.status).toBe(200)
    expect((asc.body.docs as Array<{ title: string }>).map(d => d.title)).toEqual(['Cherry', 'Manzana', 'Plátano'])

    const desc = await request.get('/api/pages?locale=es&sort=title&dir=desc')
    expect((desc.body.docs as Array<{ title: string }>).map(d => d.title)).toEqual(['Plátano', 'Manzana', 'Cherry'])
  })

  it('REST filters a localized field by its value in the chosen locale', async () => {
    await seed({ en: 'Apple', es: 'Manzana' }, 'apple')
    await seed({ en: 'Cherry' }, 'cherry')

    const es = await request.get('/api/pages?locale=es&title=Manzana')
    expect(es.status).toBe(200)
    expect((es.body.docs as Array<{ slug: string }>).map(d => d.slug)).toEqual(['apple'])

    const fallback = await request.get('/api/pages?locale=es&title=Cherry')
    expect((fallback.body.docs as Array<{ slug: string }>).map(d => d.slug)).toEqual(['cherry'])
  })

  it('the dashboard lists a localized title in the default locale, not as an object', async () => {
    await seed({ en: 'Hello', es: 'Hola' }, 'hello')

    const res = await request.get('/admin')

    expect(res.status).toBe(200)
    const cells = textOf(res.text, 'td').join('|')
    expect(cells).toContain('Hello')
    expect(cells).not.toContain('[object Object]')
  })
})

describe('localized fields inside row and tab layouts', () => {
  async function seedNote (): Promise<string> {
    const rows = await pool.sql.unsafe(
      'INSERT INTO "notes" ("heading", "code", "summary") VALUES ($1::text::jsonb, $2, $3::text::jsonb) RETURNING "id"',
      [JSON.stringify({ en: 'Hello', es: 'Hola' }), 'n1', JSON.stringify({ en: 'Summary', es: 'Resumen' })]
    )
    return String((rows[0] as { id: string }).id)
  }

  async function noteRow (id: string): Promise<{ heading: unknown, summary: unknown }> {
    const rows = await pool.sql`SELECT "heading", "summary" FROM "notes" WHERE "id" = ${id}`
    return rows[0] as { heading: unknown, summary: unknown }
  }

  it('REST create with ?locale stores each nested localized field under that locale', async () => {
    const res = await request.post('/api/notes?locale=es').send({ heading: 'Hola', code: 'n2', summary: 'Resumen' })

    expect(res.status).toBe(201)
    expect(await noteRow(String(res.body.id))).toEqual({ heading: { es: 'Hola' }, summary: { es: 'Resumen' } })
  })

  it('REST update with ?locale changes that locale and keeps the others', async () => {
    const id = await seedNote()

    const res = await request.patch(`/api/notes/${id}?locale=es`).send({ heading: 'Hola otra vez' })

    expect(res.status).toBe(200)
    expect(await noteRow(id)).toEqual({ heading: { en: 'Hello', es: 'Hola otra vez' }, summary: { en: 'Summary', es: 'Resumen' } })
  })

  it('the admin edit form has locale tabs and shows the nested values in the chosen locale', async () => {
    const id = await seedNote()

    const es = await request.get(`/admin/notes/${id}/edit?locale=es`)

    expect(es.status).toBe(200)
    expect(textOf(es.text, '.locale-tab-active')).toEqual(['Español'])
    expect(inputValue(es.text, 'heading')).toBe('Hola')
    expect(inputValue(es.text, 'summary')).toBe('Resumen')
  })

  it('saving the Spanish admin form keeps the English values', async () => {
    const id = await seedNote()
    const form = renderedForm((await request.get(`/admin/notes/${id}/edit?locale=es`)).text)

    const res = await request.post(form.action).type('form').send(withValues(form.fields, [['heading', 'Hola de nuevo']]))

    expect(res.status).toBe(302)
    expect(await noteRow(id)).toEqual({ heading: { en: 'Hello', es: 'Hola de nuevo' }, summary: { en: 'Summary', es: 'Resumen' } })
  })

  it('the admin list has a locale selector for a collection localized only inside layouts', async () => {
    await seedNote()

    const es = await request.get('/admin/notes?locale=es')

    expect(es.status).toBe(200)
    expect(textOf(es.text, '.locale-selector option[selected]')).toEqual(['Español'])
  })
})

describe('hooks on a localized write', () => {
  it('create and update hooks both see the value written, not a locale map', async () => {
    seenTitles.length = 0

    const created = await request.post('/api/hooked?locale=es').send({ title: 'Hola' })
    expect(created.status).toBe(201)
    const id = String(created.body.id)
    const afterCreate = [...seenTitles]

    seenTitles.length = 0
    const updated = await request.patch(`/api/hooked/${id}?locale=es`).send({ title: 'Hola otra vez' })
    expect(updated.status).toBe(200)

    // beforeValidate, then the field's beforeChange
    expect(afterCreate).toEqual(['Hola', 'Hola'])
    expect(seenTitles).toEqual(['Hola otra vez', 'Hola otra vez'])
    const rows = await pool.sql`SELECT "title" FROM "hooked" WHERE "id" = ${id}`
    expect((rows[0] as { title: unknown }).title).toEqual({ es: 'Hola otra vez' })
  })
})
