import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import supertest from 'supertest'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// REST writes and the admin read a date and time with no zone as UTC. Filters handed the same
// text to postgres.js, which read it in the server's zone, so on a server in Chicago a client
// that wrote and filtered with one string found nothing.

const TEST_DB = 'valence_date_filters_integration_test'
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
  await adminSql`
    SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = ${TEST_DB} AND pid <> pg_backend_pid()
  `
  await adminSql.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`)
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
  const res = await request.post('/api/events').set('Content-Type', 'application/json')
    .send({ title: 'Launch', starts: '2027-01-31T10:00' })
  expect(res.status).toBe(201)
})

async function restTitles (query: string): Promise<string[]> {
  const res = await request.get(`/api/events?${query}`)
  expect(res.status).toBe(200)
  return (res.body.docs as Array<{ title: string }>).map(d => d.title)
}

describe('REST filters read a date and time with no zone as UTC, like REST writes', () => {
  it('the server zone really is Chicago in this test', () => {
    expect(new Date('2026-12-01T00:00:00Z').getDate()).toBe(30)
  })

  it('finds the row with the string it was written with', async () => {
    expect(await restTitles('starts=2027-01-31T10:00')).toEqual(['Launch'])
  })

  it('finds it with a space between date and time, and with seconds', async () => {
    expect(await restTitles(`starts=${encodeURIComponent('2027-01-31 10:00:00')}`)).toEqual(['Launch'])
  })

  it('still finds it with an explicit zone, and not at the Chicago reading of the time', async () => {
    expect(await restTitles('starts=2027-01-31T10:00Z')).toEqual(['Launch'])
    expect(await restTitles(`starts=${encodeURIComponent('2027-01-31T04:00-06:00')}`)).toEqual(['Launch'])
    expect(await restTitles(`starts=${encodeURIComponent('2027-01-31T10:00-06:00')}`)).toEqual([])
  })
})

describe('admin list filters read a date and time with no zone as UTC, like the admin form', () => {
  it('lists the row for filter_starts with the time the editor typed', async () => {
    const hit = await request.get('/admin/events?filter_starts=2027-01-31T10:00')
    expect(hit.status).toBe(200)
    expect(hit.text).toContain('Launch')
    const miss = await request.get('/admin/events?filter_starts=2027-01-31T16:00')
    expect(miss.status).toBe(200)
    expect(miss.text).not.toContain('Launch')
  })
})

// postgres.js turns a date filter into new Date(text).toISOString(), which throws on text that
// is no date: REST answered 500 "Invalid time value" and the admin list showed no documents.
describe('a date filter that is not a date', () => {
  it('REST answers 400 and names the filter', async () => {
    for (const name of ['starts', 'created_at']) {
      const res = await request.get(`/api/events?${name}=nope`)
      expect(res.status).toBe(400)
      expect(res.body.error).toBe(`Invalid filter value for ${name}: must be an ISO 8601 date`)
    }
  })

  it('REST still takes an hour-only zone, which postgres.js cannot read', async () => {
    expect(await restTitles(`starts=${encodeURIComponent('2027-01-31T11:00+01')}`)).toEqual(['Launch'])
  })

  it('the admin list drops it, like a filter on a field that does not exist, and shows every row', async () => {
    const res = await request.get('/admin/events?filter_starts=nope')
    expect(res.status).toBe(200)
    expect(res.text).toContain('Launch')
  })
})
