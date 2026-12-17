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

// Array and blocks rows travel as JSON in one hidden input and are stored as JSONB
const trips = collection({
  slug: 'trips',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  fields: [
    field.text({ name: 'title', required: true }),
    field.array({ name: 'stops', fields: [field.text({ name: 'label' }), field.date({ name: 'at' })] }),
    field.blocks({ name: 'legs', blocks: [{ slug: 'leg', fields: [field.date({ name: 'departs' })] }] })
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
  await pool.sql.unsafe(generateCreateTableSql(trips))
  await pool.sql.unsafe(`CREATE TABLE IF NOT EXISTS "document_revisions" (
    "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    "collection_slug" TEXT NOT NULL,
    "document_id" UUID NOT NULL,
    "revision_number" INTEGER NOT NULL,
    "data" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE("collection_slug", "document_id", "revision_number")
  )`)

  app = await startTestApp({ pool, collections: [events, trips], requireAuth: false })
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
  await pool.sql.unsafe('DELETE FROM "trips"')
  await pool.sql.unsafe('DELETE FROM "document_revisions"')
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

describe('admin keeps milliseconds through an unchanged save', () => {
  it('an edit form posted back unchanged keeps 03:30:15.123 UTC to the millisecond', async () => {
    const id = await createEvent('2026-12-01T03:30:15.123Z')
    const page = await request.get(`/admin/events/${id}/edit`)

    const res = await request.post(`/admin/events/${id}/edit`)
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(new URLSearchParams(browserFormFields(page.text)).toString())

    expect(res.status).toBe(302)
    expect(await startsOf(id)).toBe('2026-12-01T03:30:15.123Z')
  })
})

// The admin saved each revision as JSON.stringify(doc) bound to the JSONB column, which
// postgres.js encodes again: the column held one JSON string, and the diff page listed
// its characters as fields (0: "{", 1: "\"", ...).
describe('admin revision history stores and shows the document fields', () => {
  async function editTwice (id: string): Promise<void> {
    for (const title of ['Launch moved', 'Launch moved again']) {
      const page = await request.get(`/admin/events/${id}/edit`)
      const body = new URLSearchParams(browserFormFields(page.text))
      body.set('title', title)
      const res = await request.post(`/admin/events/${id}/edit`)
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(body.toString())
      expect(res.status).toBe(302)
    }
  }

  function diffRows (html: string): string[] {
    return (html.match(/<tr[^>]*><td>.*?<\/tr>/g) ?? []).map(visibleText)
  }

  it('a revision is stored as a JSON object of the document', async () => {
    const id = await createEvent('2026-12-01')
    await editTwice(id)

    const rows = await pool.sql`SELECT jsonb_typeof("data") AS kind, "data"->>'title' AS title FROM "document_revisions" WHERE "document_id" = ${id} ORDER BY "revision_number"`

    expect(rows.map(r => [r.kind, r.title])).toEqual([['object', 'Launch moved'], ['object', 'Launch moved again']])
  })

  it('the diff page lists each field with its value before and after', async () => {
    const id = await createEvent('2026-12-01')
    await editTwice(id)

    const res = await request.get(`/admin/events/${id}/history/2`)

    expect(res.status).toBe(200)
    const rows = diffRows(res.text)
    expect(rows).toContain('titleLaunch movedLaunch moved again')
    expect(rows).not.toContain('0{{')
  })

  it('a revision that moved a date shows both values in UTC, a bare day for midnight', async () => {
    const id = await createEvent('2026-12-01T03:30:00Z')
    for (const starts of ['2026-12-01T03:30', '2026-12-02']) {
      const page = await request.get(`/admin/events/${id}/edit`)
      const body = new URLSearchParams(browserFormFields(page.text))
      body.set('starts', starts)
      const res = await request.post(`/admin/events/${id}/edit`)
        .set('Content-Type', 'application/x-www-form-urlencoded')
        .send(body.toString())
      expect(res.status).toBe(302)
    }

    const res = await request.get(`/admin/events/${id}/history/2`)

    expect(res.status).toBe(200)
    expect(diffRows(res.text)).toContain('starts2026-12-01 03:30 UTC2026-12-02')
  })

  it('a revision saved the old way, as one JSON string, still shows its fields', async () => {
    const id = await createEvent('2026-12-01')
    for (const [n, title] of [[1, 'Old one'], [2, 'Old two']] as const) {
      await pool.sql`INSERT INTO "document_revisions" ("collection_slug", "document_id", "revision_number", "data")
        VALUES ('events', ${id}, ${n}, to_jsonb(${JSON.stringify({ title })}::text))`
    }

    const res = await request.get(`/admin/events/${id}/history/2`)

    expect(res.status).toBe(200)
    expect(diffRows(res.text)).toContain('titleOld oneOld two')
  })
})

/**
 * What the array and blocks editors post after an editor touches a row: each row rebuilt
 * from its inputs' values, so a date with a time is the datetime-local value, zone-less.
 */
function rowsFromInputs (fields: Array<[string, string]>, name: string): Array<Record<string, string>> {
  const rows: Array<Record<string, string>> = []
  const pattern = new RegExp(`^${name}\\[(\\d+)\\]\\[(\\w+)\\]$`)
  for (const [key, value] of fields) {
    const match = pattern.exec(key)
    if (match === null) continue
    const index = Number(match[1])
    rows[index] = { ...rows[index], [String(match[2])]: value }
  }
  return rows
}

describe('admin keeps the UTC of a date with a time inside array and blocks rows', () => {
  it('a row edited in the form stores its date and time with the zone, as 10:30 UTC', async () => {
    const created = await app.cms.api.create({
      collection: 'trips',
      data: {
        title: 'Coast',
        stops: [{ label: 'Harbour', at: '2026-12-01T10:30:00.000Z' }],
        legs: [{ blockType: 'leg', departs: '2026-12-02T08:15:00.000Z' }]
      }
    })
    expect(created.isOk()).toBe(true)
    const id = String((await pool.sql`SELECT "id" FROM "trips"`)[0]?.id)
    const page = await request.get(`/admin/trips/${id}/edit`)
    const fields = browserFormFields(page.text)
    const stops = rowsFromInputs(fields, 'stops').map(row => ({ ...row, label: 'Harbour wall' }))
    const legs = rowsFromInputs(fields, 'legs').map(row => ({ blockType: 'leg', ...row }))
    expect(stops).toEqual([{ label: 'Harbour wall', at: '2026-12-01T10:30' }])
    expect(legs).toEqual([{ blockType: 'leg', departs: '2026-12-02T08:15' }])
    const body = new URLSearchParams(fields.filter(([key]) => !key.includes('[')))
    body.set('stops', JSON.stringify(stops))
    body.set('legs', JSON.stringify(legs))

    const res = await request.post(`/admin/trips/${id}/edit`)
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(body.toString())

    expect(res.status).toBe(302)
    const rows = await pool.sql`SELECT "stops", "legs" FROM "trips" WHERE "id" = ${id}`
    const stored = rows[0] as { stops: Array<{ at: string }>, legs: Array<{ departs: string }> }
    expect(new Date(stored.stops[0]?.at ?? '').toISOString()).toBe('2026-12-01T10:30:00.000Z')
    expect(stored.stops[0]?.at).toMatch(/Z$/)
    expect(new Date(stored.legs[0]?.departs ?? '').toISOString()).toBe('2026-12-02T08:15:00.000Z')
    expect(stored.legs[0]?.departs).toMatch(/Z$/)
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
