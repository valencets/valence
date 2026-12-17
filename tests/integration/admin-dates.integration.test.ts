import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import supertest from 'supertest'
import { Window } from 'happy-dom'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// A date field is a TIMESTAMPTZ column that postgres.js reads back as a Date. The admin
// printed it with Date#toString, so a server west of UTC showed 2026-12-01 as Nov 30.

const TEST_DB = 'valence_admin_dates_integration_test'
const WEST = 'America/Chicago'

const events = collection({
  slug: 'events',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  timestamps: true,
  fields: [
    field.text({ name: 'title', required: true }),
    field.date({ name: 'starts' })
  ]
})

let pool: DbPool
let app: TestApp
let request: supertest.Agent
let previousTz: string | undefined

beforeAll(async () => {
  previousTz = process.env.TZ
  process.env.TZ = WEST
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
  await pool.sql.unsafe(generateCreateTableSql(events))

  app = await startTestApp({ pool, collections: [events], requireAuth: false })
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
  if (previousTz === undefined) delete process.env.TZ
  else process.env.TZ = previousTz
}, DB_HOOK_TIMEOUT_MS)

beforeEach(async () => {
  await pool.sql.unsafe('DELETE FROM "events"')
})

function visibleText (html: string): string {
  return html.split(/<[^>]*>/).join('')
}

/** The fields a browser would submit for the admin form in `html` (text inputs only here). */
function browserFormFields (html: string): Array<[string, string]> {
  const window = new Window()
  window.document.body.innerHTML = html
  const form = window.document.querySelector('form.admin-form')
  if (form === null) return []
  return [...form.querySelectorAll('input[name]')]
    .filter(el => !['file', 'submit', 'checkbox'].includes(el.getAttribute('type') ?? 'text'))
    .map(el => [el.getAttribute('name') ?? '', el.getAttribute('value') ?? ''])
}

async function startsOf (id: string): Promise<string> {
  const rows = await pool.sql`SELECT "starts" FROM "events" WHERE "id" = ${id}`
  return (rows[0]?.starts as Date).toISOString()
}

async function createEvent (starts: string): Promise<string> {
  const created = await app.cms.api.create({ collection: 'events', data: { title: 'Launch', starts } })
  expect(created.isOk()).toBe(true)
  const rows = await pool.sql`SELECT "id" FROM "events"`
  return String(rows[0]?.id)
}

describe('admin prints stored dates as stored, with the server in Chicago', () => {
  it('the zone took effect in this process', () => {
    expect(new Date('2026-12-01T00:00:00Z').getDate()).toBe(30)
  })

  it('list shows a date saved as 2026-12-01 as that day', async () => {
    await createEvent('2026-12-01')

    const res = await request.get('/admin/events')

    expect(res.status).toBe(200)
    const text = visibleText(res.text)
    expect(text).toContain('2026-12-01')
    expect(text).not.toContain('Nov 30')
    expect(text).not.toContain('GMT')
  })

  it('list shows a date with a time in UTC', async () => {
    await createEvent('2026-12-01T03:30:00Z')

    const res = await request.get('/admin/events')

    expect(visibleText(res.text)).toContain('2026-12-01 03:30 UTC')
  })

  it('dashboard shows the created time in UTC, not the server zone', async () => {
    await createEvent('2026-12-01')
    await pool.sql.unsafe('UPDATE "events" SET "created_at" = \'2026-12-01T02:05:00Z\'')

    const res = await request.get('/admin')

    expect(res.status).toBe(200)
    const text = visibleText(res.text)
    expect(text).toContain('2026-12-01 02:05 UTC')
    expect(text).not.toContain('GMT')
  })

  it('edit form puts the stored day in the date input', async () => {
    const id = await createEvent('2026-12-01')

    const res = await request.get(`/admin/events/${id}/edit`)

    expect(res.status).toBe(200)
    expect(res.text).toMatch(/type="date" name="starts" value="2026-12-01"/)
  })

  it('an edit form posted back unchanged keeps the day of a date-only value', async () => {
    const id = await createEvent('2026-12-01')
    const page = await request.get(`/admin/events/${id}/edit`)

    const res = await request.post(`/admin/events/${id}/edit`)
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(new URLSearchParams(browserFormFields(page.text)).toString())

    expect(res.status).toBe(302)
    expect(await startsOf(id)).toBe('2026-12-01T00:00:00.000Z')
  })

  it('an edit form posted back unchanged keeps the time of a date that has one', async () => {
    const id = await createEvent('2026-12-01T03:30:00Z')
    const page = await request.get(`/admin/events/${id}/edit`)

    const res = await request.post(`/admin/events/${id}/edit`)
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(new URLSearchParams(browserFormFields(page.text)).toString())

    expect(res.status).toBe(302)
    expect(await startsOf(id)).toBe('2026-12-01T03:30:00.000Z')
  })
})

describe('REST reads a date and time with no zone as UTC, with the server in Chicago', () => {
  it('stores 2027-01-31T10:00 as 10:00 UTC, not 10:00 in Chicago', async () => {
    const res = await request.post('/api/events').set('Content-Type', 'application/json')
      .send({ title: 'Launch', starts: '2027-01-31T10:00' })

    expect(res.status).toBe(201)
    expect(await startsOf(String(res.body.id))).toBe('2027-01-31T10:00:00.000Z')
  })
})
