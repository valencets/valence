import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import supertest from 'supertest'
import { Window } from 'happy-dom'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// A localized column is JSONB; read in a locale it came out as text, so a number sorted as
// text (10, 2, 9) and a boolean filter compared text with a boolean (500).

const TEST_DB = 'valence_localized_typed_integration_test'

const ranked = collection({
  slug: 'ranked',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  fields: [
    field.text({ name: 'name', required: true }),
    field.number({ name: 'rank', localized: true }),
    field.boolean({ name: 'featured', localized: true })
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
  await adminSql`
    SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = ${TEST_DB} AND pid <> pg_backend_pid()
  `
  await adminSql.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`)
  await adminSql.unsafe(`CREATE DATABASE ${TEST_DB}`)
  await adminSql.end()

  pool = createPool(getTestDbConfig(TEST_DB))
  await pool.sql.unsafe('CREATE EXTENSION IF NOT EXISTS "pgcrypto";')
  await pool.sql.unsafe(generateCreateTableSql(ranked, true))
  const seed = [
    ['ten', { en: 1, es: 10 }, { en: false, es: true }],
    ['two', { en: 3, es: 2 }, { en: true, es: false }],
    ['nine', { en: 2 }, { en: false }]
  ] as const
  for (const [name, rank, featured] of seed) {
    await pool.sql.unsafe(
      'INSERT INTO "ranked" ("name", "rank", "featured") VALUES ($1, $2::text::jsonb, $3::text::jsonb)',
      [name, JSON.stringify(name === 'nine' ? { ...rank, es: 9 } : rank), JSON.stringify(featured)]
    )
  }

  app = await startTestApp({ pool, collections: [ranked], requireAuth: false, localization })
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

function names (body: { docs: Array<{ name: string }> }): string[] {
  return body.docs.map(d => d.name)
}

describe('localized number and boolean columns read in a locale', () => {
  it('REST sorts a localized number as a number: 2, 9, 10', async () => {
    const res = await request.get('/api/ranked?locale=es&sort=rank&dir=asc')
    expect(res.status).toBe(200)
    expect((res.body.docs as Array<{ rank: unknown }>).map(d => d.rank)).toEqual([2, 9, 10])
    const desc = await request.get('/api/ranked?locale=es&sort=rank&dir=desc')
    expect(names(desc.body)).toEqual(['ten', 'nine', 'two'])
  })

  it('the admin list sorts a localized number as a number', async () => {
    const res = await request.get('/admin/ranked?locale=es&sort=rank&dir=asc')
    expect(res.status).toBe(200)
    const window = new Window()
    window.document.body.innerHTML = res.text
    const cells = [...window.document.querySelectorAll('td')].map(el => (el.textContent ?? '').trim()).join('|')
    expect(cells.indexOf('two')).toBeGreaterThan(-1)
    expect(cells.indexOf('two')).toBeLessThan(cells.indexOf('nine'))
    expect(cells.indexOf('nine')).toBeLessThan(cells.indexOf('ten'))
  })

  it('REST filters a localized boolean in the chosen locale', async () => {
    const res = await request.get('/api/ranked?locale=es&featured=true')
    expect(res.body.error).toBeUndefined()
    expect(res.status).toBe(200)
    expect(names(res.body)).toEqual(['ten'])
  })
})
