import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import supertest from 'supertest'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// A localized column is JSONB, so it can hold a value its type refuses: 1.5 in an integer
// field, words in a date field. Read in a locale, that one row used to fail the cast and turn
// every ?locale= read of the collection into a 500. A bad value must read as null, and the
// write paths must refuse such values in the first place.

const TEST_DB = 'valence_localized_bad_values_integration_test'

const events = collection({
  slug: 'events',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  fields: [
    field.text({ name: 'name', required: true }),
    field.number({ name: 'rank', localized: true }),
    field.date({ name: 'when', localized: true }),
    field.boolean({ name: 'featured', localized: true }),
    field.number({ name: 'seats' }),
    field.date({ name: 'opens' })
  ]
})

const localization = {
  defaultLocale: 'en',
  locales: [{ code: 'en', label: 'English' }, { code: 'es', label: 'Español' }]
}

let pool: DbPool
let app: TestApp
let request: supertest.Agent

async function seed (name: string, rank: unknown, when: unknown, featured: unknown): Promise<void> {
  await pool.sql.unsafe(
    'INSERT INTO "events" ("name", "rank", "when", "featured") VALUES ($1, $2::text::jsonb, $3::text::jsonb, $4::text::jsonb)',
    [name, JSON.stringify(rank), JSON.stringify(when), JSON.stringify(featured)]
  )
}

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
  await pool.sql.unsafe(generateCreateTableSql(events, true))
  await seed('ten', { en: 1, es: 10 }, { en: '2027-01-10', es: '2027-01-10' }, { en: false, es: true })
  await seed('two', { en: 3, es: 2 }, { en: '2027-01-02', es: '2027-01-02' }, { en: true, es: false })
  // Rows a write path let through before values were checked
  await seed('half', { en: 4, es: 1.5 }, { en: '2027-01-05', es: 'next tuesday' }, { en: true, es: 'maybe' })

  app = await startTestApp({ pool, collections: [events], requireAuth: false, localization })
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

interface Row { name: string, rank: unknown, when: unknown, featured: unknown }

function byName (body: { docs: Row[] }, name: string): Row | undefined {
  return body.docs.find(d => d.name === name)
}

describe('a localized value its column type refuses', () => {
  it('a locale read lists every row and reads the bad values as null', async () => {
    const res = await request.get('/api/events?locale=es')
    expect(res.body.error).toBeUndefined()
    expect(res.status).toBe(200)
    expect(res.body.docs).toHaveLength(3)
    const half = byName(res.body, 'half')
    expect(half?.rank).toBeNull()
    expect(half?.when).toBeNull()
    expect(half?.featured).toBeNull()
    expect(byName(res.body, 'ten')?.rank).toBe(10)
  })

  it('sorting a locale by the number or the date still answers and orders the good rows', async () => {
    const rank = await request.get('/api/events?locale=es&sort=rank&dir=asc')
    expect(rank.status).toBe(200)
    expect((rank.body.docs as Row[]).map(d => d.name).filter(n => n !== 'half')).toEqual(['two', 'ten'])
    const when = await request.get('/api/events?locale=es&sort=when&dir=desc')
    expect(when.status).toBe(200)
    expect((when.body.docs as Row[]).map(d => d.name).filter(n => n !== 'half')).toEqual(['ten', 'two'])
  })

  it('filtering a locale by the boolean still answers and skips the bad row', async () => {
    const res = await request.get('/api/events?locale=es&featured=true')
    expect(res.status).toBe(200)
    expect((res.body.docs as Row[]).map(d => d.name)).toEqual(['ten'])
  })

  it('the admin list in a locale answers and shows every row', async () => {
    const res = await request.get('/admin/events?locale=es&sort=rank&dir=asc')
    expect(res.status).toBe(200)
    expect(res.text).toContain('half')
    expect(res.text).toContain('ten')
  })

  it('REST refuses a fraction in a whole-number field, localized or not', async () => {
    const localized = await request.post('/api/events?locale=es').send({ name: 'frac', rank: 1.5 })
    expect(localized.status).toBe(400)
    const plain = await request.post('/api/events').send({ name: 'frac', seats: 2.5 })
    expect(plain.status).toBe(400)
  })

  it('REST refuses a date that is not a date, localized or not', async () => {
    const localized = await request.post('/api/events?locale=es').send({ name: 'junk', when: 'next tuesday' })
    expect(localized.status).toBe(400)
    const plain = await request.post('/api/events').send({ name: 'junk', opens: 'soon' })
    expect(plain.status).toBe(400)
    const good = await request.post('/api/events?locale=es').send({ name: 'ok', rank: 7, when: '2027-02-01' })
    expect(good.status).toBe(201)
  })

  it('REST refuses a whole number outside the INTEGER range, localized or not', async () => {
    const localized = await request.post('/api/events?locale=es').send({ name: 'big', rank: 3000000000 })
    expect(localized.status).toBe(400)
    const plain = await request.post('/api/events').send({ name: 'big', seats: 3000000000 })
    expect(plain.status).toBe(400)
  })

  it('REST refuses a day that is not on the calendar and stores a +05 zone as that instant', async () => {
    const localized = await request.post('/api/events?locale=es').send({ name: 'feb30', when: '2024-02-30' })
    expect(localized.status).toBe(400)
    const plain = await request.post('/api/events').send({ name: 'feb30', opens: '2024-02-30' })
    expect(plain.status).toBe(400)
    const zoned = await request.post('/api/events').send({ name: 'zoned', opens: '2027-01-31T10:00:00+05' })
    expect(zoned.status).toBe(201)
    const rows = await pool.sql.unsafe('SELECT "opens" FROM "events" WHERE "name" = \'zoned\'')
    expect((rows[0]?.opens as Date).toISOString()).toBe('2027-01-31T05:00:00.000Z')
  })
})
