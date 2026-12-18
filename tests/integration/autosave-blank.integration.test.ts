import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import supertest from 'supertest'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// Autosave is the draft path editors hit while they type. When a required field was
// blank it wrote the raw form strings, so an empty optional number or date reached
// Postgres as '' and every autosave failed with a 500 until the field was filled.
// A cleared richtext editor posts <p></p>, which counted as content.

const TEST_DB = 'valence_autosave_blank_integration_test'

const notes = collection({
  slug: 'notes',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  versions: { drafts: true },
  fields: [
    field.text({ name: 'title', required: true }),
    field.number({ name: 'price' }),
    field.date({ name: 'due' }),
    field.richtext({ name: 'body', required: true })
  ]
})

let pool: DbPool
let app: TestApp
let request: supertest.Agent

beforeAll(async () => {
  const adminSql = createAdminSql()
  await adminSql.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`)
  await adminSql.unsafe(`CREATE DATABASE ${TEST_DB}`)
  await adminSql.end()
  pool = createPool(getTestDbConfig(TEST_DB))
  await pool.sql.unsafe('CREATE EXTENSION IF NOT EXISTS "pgcrypto";')
  await pool.sql.unsafe(generateCreateTableSql(notes, true))
  app = await startTestApp({ pool, collections: [notes], requireAuth: false })
  request = supertest.agent(app.server)
}, DB_HOOK_TIMEOUT_MS)

afterAll(async () => {
  await app.close()
  await closePool(pool)
  const adminSql = createAdminSql()
  await adminSql.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`)
  await adminSql.end()
}, DB_HOOK_TIMEOUT_MS)

interface NoteRow { title: string, price: number | null, due: Date | null, body: string }

async function draftNote (): Promise<string> {
  const created = await app.cms.api.create({
    collection: 'notes',
    data: { title: 'Kept', price: 5, due: '2026-01-02', body: '<p>Text</p>' },
    draft: true
  })
  return String(created.isOk() ? created.value.id : '')
}

async function readNote (id: string): Promise<NoteRow> {
  const rows = await pool.sql.unsafe('SELECT title, price, due, body FROM "notes" WHERE id = $1', [id])
  const row = rows[0] ?? {}
  return { title: row.title, price: row.price, due: row.due, body: row.body }
}

async function autosave (id: string, form: Record<string, string>): Promise<supertest.Response> {
  const edit = await request.get(`/admin/notes/${id}/edit`)
  const token = /<val-autosave[^>]*csrf-token="([^"]+)"/.exec(edit.text)?.[1] ?? ''
  return request.post(`/admin/notes/${id}/autosave`).type('form').send({ _csrf: token, ...form })
}

describe('autosave with a blank required field', () => {
  it('saves the emptied optional number and date as null and keeps the stored title', async () => {
    const id = await draftNote()
    const res = await autosave(id, { title: '', price: '', due: '', body: '<p>Text</p>' })
    expect(res.status).toBe(200)
    expect(res.body.success).toBe(true)
    expect(res.body.unsaved).toEqual(['title: Required'])
    const row = await readNote(id)
    expect(row).toEqual({ title: 'Kept', price: null, due: null, body: '<p>Text</p>' })
  })

  it('saves the valid fields and never stores spaces in a required title', async () => {
    const id = await draftNote()
    const res = await autosave(id, { title: '   ', price: '7', due: '2026-03-04', body: '<p>New</p>' })
    expect(res.status).toBe(200)
    const row = await readNote(id)
    expect(row.title).toBe('Kept')
    expect(row.price).toBe(7)
    expect(row.body).toBe('<p>New</p>')
  })

  it('keeps a cleared richtext editor out of a required body', async () => {
    const id = await draftNote()
    const res = await autosave(id, { title: 'Renamed', price: '', due: '', body: '<p></p>' })
    expect(res.status).toBe(200)
    expect(res.body.unsaved).toEqual(['body: Required'])
    const row = await readNote(id)
    expect(row).toEqual({ title: 'Renamed', price: null, due: null, body: '<p>Text</p>' })
  })

  it('lists nothing as unsaved when every field is valid', async () => {
    const id = await draftNote()
    const res = await autosave(id, { title: 'Fine', price: '3', due: '', body: '<p>Ok</p>' })
    expect(res.status).toBe(200)
    expect(res.body.unsaved).toBeUndefined()
  })
})

describe('required richtext', () => {
  it('refuses an empty editor document over REST', async () => {
    const res = await request.post('/api/notes').send({ title: 'R', body: '<p></p>' })
    expect(res.status).toBe(400)
    expect(JSON.stringify(res.body)).toContain('Required')
  })

  it('refuses an empty editor document from the admin form and keeps the stored body', async () => {
    const id = await draftNote()
    const edit = await request.get(`/admin/notes/${id}/edit`)
    const token = /name="_csrf" value="([^"]+)"/.exec(edit.text)?.[1] ?? ''
    const res = await request.post(`/admin/notes/${id}/edit`).type('form')
      .send({ _csrf: token, _action: 'draft', title: 'Kept', body: '<p><br></p>' })
    expect(res.text).toContain('body: Required')
    expect((await readNote(id)).body).toBe('<p>Text</p>')
  })

  it('still takes a body that is only an image', async () => {
    const res = await request.post('/api/notes').send({ title: 'I', body: '<p><img src="/media/a.png" alt=""></p>' })
    expect(res.status).toBe(201)
  })
})
