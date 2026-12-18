import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import supertest from 'supertest'
import { Window } from 'happy-dom'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// A localized group or array is one JSONB object per locale. The edit form turned the chosen
// locale's value into a string with String(): "[object Object]", so the group's inputs came
// up empty and saving the form overwrote the stored value.

const TEST_DB = 'valence_admin_localized_values_integration_test'

const pages = collection({
  slug: 'pages',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  timestamps: true,
  fields: [
    field.text({ name: 'slug', required: true }),
    field.group({ name: 'seo', localized: true, fields: [field.text({ name: 'desc' })] }),
    field.array({ name: 'tags', localized: true, fields: [field.text({ name: 'label' })] })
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

  app = await startTestApp({ pool, collections: [pages], requireAuth: false, localization })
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
})

async function seed (): Promise<string> {
  const rows = await pool.sql.unsafe(
    'INSERT INTO "pages" ("slug", "seo", "tags") VALUES ($1, $2::text::jsonb, $3::text::jsonb) RETURNING "id"',
    ['p', JSON.stringify({ en: { desc: 'Hello' }, es: { desc: 'Hola' } }), JSON.stringify({ en: [{ label: 'a' }], es: [{ label: 'b' }] })]
  )
  return String((rows[0] as { id: string }).id)
}

async function storedRow (id: string): Promise<{ seo: unknown, tags: unknown }> {
  const rows = await pool.sql`SELECT "seo", "tags" FROM "pages" WHERE "id" = ${id}`
  return rows[0] as { seo: unknown, tags: unknown }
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

describe('admin edit of localized groups and arrays', () => {
  it('shows the group and array values of the chosen locale', async () => {
    const id = await seed()
    const en = (await request.get(`/admin/pages/${id}/edit`)).text
    expect(inputValue(en, 'seo[desc]')).toBe('Hello')
    expect(JSON.parse(inputValue(en, 'tags') ?? 'null')).toEqual([{ label: 'a' }])
    const es = (await request.get(`/admin/pages/${id}/edit?locale=es`)).text
    expect(inputValue(es, 'seo[desc]')).toBe('Hola')
    expect(JSON.parse(inputValue(es, 'tags') ?? 'null')).toEqual([{ label: 'b' }])
  })

  it('saving the Spanish form changes the Spanish values and keeps the English ones', async () => {
    const id = await seed()
    const form = renderedForm((await request.get(`/admin/pages/${id}/edit?locale=es`)).text)
    const res = await request.post(form.action).type('form').send(withValues(form.fields, [['seo[desc]', 'Hola de nuevo']]))
    expect(res.status).toBe(302)
    expect(await storedRow(id)).toEqual({
      seo: { en: { desc: 'Hello' }, es: { desc: 'Hola de nuevo' } },
      tags: { en: [{ label: 'a' }], es: [{ label: 'b' }] }
    })
  })
})
