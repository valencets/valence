import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import postgres from 'postgres'
import { buildCms, collection, field, generateCreateTableSql, generateSchemaSyncSql } from '@valencets/cms'
import { closePool, createPool } from '@valencets/db'
import { createAdminSql, getTestDbConfig, isTestPostgresRunning, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// A select's option check is `CHECK ("x" IN (...))`. When the field is localized the
// column is JSONB, and that check made the generated SQL unusable: CREATE TABLE failed
// on a fresh database and ALTER ... TYPE JSONB failed on an existing table. The check
// must hold each locale's value to the options and keep every existing value.

const DB = 'valence_localized_select_integration_test'
const LOCALIZATION = { defaultLocale: 'en', locales: [{ code: 'en', label: 'English' }, { code: 'es', label: 'Español' }] }
const OPTIONS = [{ label: 'Calm', value: 'calm' }, { label: 'Loud', value: 'loud' }, { label: "It's odd", value: "it's odd" }]

function posts (localized: boolean) {
  return collection({
    slug: 'posts',
    fields: [
      field.text({ name: 'title', required: true }),
      field.select({ name: 'tone', localized, options: OPTIONS })
    ]
  })
}

async function existingTables (sql: postgres.Sql): Promise<Map<string, Map<string, string>>> {
  const rows = await sql<Array<{ table_name: string, column_name: string, data_type: string }>>`
    SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public'`
  const tables = new Map<string, Map<string, string>>()
  for (const r of rows) {
    const cols = tables.get(r.table_name) ?? new Map<string, string>()
    cols.set(r.column_name, r.data_type)
    tables.set(r.table_name, cols)
  }
  return tables
}

async function resetSchema (sql: postgres.Sql): Promise<void> {
  await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;')
}

async function insertTone (sql: postgres.Sql, tone: string): Promise<string> {
  return await sql.unsafe('INSERT INTO "posts" ("title", "tone") VALUES (\'x\', $1::text::jsonb)', [tone])
    .then(() => 'ok', (e: Error) => e.message)
}

describe.skipIf(!isTestPostgresRunning())('localized select columns in real Postgres', () => {
  let sql: postgres.Sql

  beforeAll(async () => {
    const admin = createAdminSql()
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB}`)
    await admin.unsafe(`CREATE DATABASE ${DB}`)
    await admin.end()
    sql = postgres({ ...getTestDbConfig(DB), onnotice: () => {} })
  }, DB_HOOK_TIMEOUT_MS)

  afterAll(async () => {
    await sql.end()
    const admin = createAdminSql()
    await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${DB} AND pid <> pg_backend_pid()`
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB}`)
    await admin.end()
  }, DB_HOOK_TIMEOUT_MS)

  it('creates a fresh table and holds each locale value to the options', async () => {
    await resetSchema(sql)
    const plan = generateSchemaSyncSql([posts(true)], new Map(), { defaultLocale: 'en' })
    expect(plan.isOk()).toBe(true)
    const applied = await sql.unsafe(plan.isOk() ? plan.value.sql : '').then(() => 'ok', (e: Error) => e.message)
    expect(applied).toBe('ok')

    expect(await insertTone(sql, '{"en":"calm","es":"loud"}')).toBe('ok')
    expect(await insertTone(sql, '{"en":"it\'s odd","es":null}')).toBe('ok')
    expect(await insertTone(sql, '{"en":"calm","es":"angry"}')).toMatch(/check constraint/)
    expect(await insertTone(sql, '"calm"')).toMatch(/check constraint/)
    expect(await insertTone(sql, '{"en":["calm"]}')).toMatch(/check constraint/)
  })

  it('converts an existing table with rows and keeps every value under the default locale', async () => {
    await resetSchema(sql)
    await sql.unsafe('CREATE EXTENSION IF NOT EXISTS "pgcrypto";')
    await sql.unsafe(generateCreateTableSql(posts(false)))
    await sql.unsafe('INSERT INTO "posts" ("title", "tone") VALUES (\'a\', \'calm\'), (\'b\', \'it\'\'s odd\'), (\'c\', NULL)')

    const plan = generateSchemaSyncSql([posts(true)], await existingTables(sql), { defaultLocale: 'en' })
    expect(plan.isOk()).toBe(true)
    const applied = await sql.unsafe(plan.isOk() ? plan.value.sql : '').then(() => 'ok', (e: Error) => e.message)
    expect(applied).toBe('ok')

    const rows = await sql<Array<{ title: string, tone: unknown }>>`SELECT "title", "tone" FROM "posts" ORDER BY "title"`
    expect(rows.map(r => [r.title, r.tone])).toEqual([['a', { en: 'calm' }], ['b', { en: "it's odd" }], ['c', null]])
    expect(await insertTone(sql, '{"en":"loud"}')).toBe('ok')
    expect(await insertTone(sql, '{"en":"angry"}')).toMatch(/check constraint/)

    const again = generateSchemaSyncSql([posts(true)], await existingTables(sql), { defaultLocale: 'en' })
    expect(again.isOk() ? again.value.sql : 'error').toBe('')
  })

  it('saves and reads a localized select per locale through the CMS', async () => {
    const pool = createPool(getTestDbConfig(DB))
    const built = buildCms({ db: pool, secret: 'test-secret', collections: [posts(true)], localization: LOCALIZATION })
    expect(built.isOk()).toBe(true)
    if (built.isErr()) return
    const cms = built.value
    const created = await cms.api.create({ collection: 'posts', data: { title: 'd', tone: 'calm' }, locale: 'en' })
    expect(created.isOk(), created.isErr() ? created.error.message : '').toBe(true)
    const id = String(created.isOk() ? created.value.id : '')
    const updated = await cms.api.update({ collection: 'posts', id, data: { tone: 'loud' }, locale: 'es' })
    expect(updated.isOk(), updated.isErr() ? updated.error.message : '').toBe(true)
    const es = await cms.api.findByID({ collection: 'posts', id, locale: 'es' })
    const en = await cms.api.findByID({ collection: 'posts', id, locale: 'en' })
    expect(es.isOk() ? es.value?.tone : null).toBe('loud')
    expect(en.isOk() ? en.value?.tone : null).toBe('calm')
    await closePool(pool)
  })

  // The DO block that clears the way for ALTER ... TYPE JSONB drops only checks on the
  // localized column alone. Another select's option check and a hand-added check on
  // another column must still hold after the conversion.
  it('keeps the checks of other columns when it converts one select', async () => {
    await resetSchema(sql)
    await sql.unsafe('CREATE EXTENSION IF NOT EXISTS "pgcrypto";')
    const withMood = (localized: boolean) => collection({
      slug: 'posts',
      fields: [
        field.text({ name: 'title', required: true }),
        field.select({ name: 'tone', localized, options: OPTIONS }),
        field.select({ name: 'mood', options: [{ label: 'Up', value: 'up' }, { label: 'Down', value: 'down' }] })
      ]
    })
    await sql.unsafe(generateCreateTableSql(withMood(false)))
    await sql.unsafe('ALTER TABLE "posts" ADD CONSTRAINT posts_title_short CHECK (length("title") < 10)')
    await sql.unsafe('INSERT INTO "posts" ("title", "tone", "mood") VALUES (\'a\', \'calm\', \'up\')')

    const plan = generateSchemaSyncSql([withMood(true)], await existingTables(sql), { defaultLocale: 'en' })
    expect(plan.isOk()).toBe(true)
    const applied = await sql.unsafe(plan.isOk() ? plan.value.sql : '').then(() => 'ok', (e: Error) => e.message)
    expect(applied).toBe('ok')

    const insert = (title: string, mood: string): Promise<string> =>
      sql.unsafe('INSERT INTO "posts" ("title", "tone", "mood") VALUES ($1, \'{"en":"calm"}\'::jsonb, $2)', [title, mood])
        .then(() => 'ok', (e: Error) => e.message)
    expect(await insert('b', 'down')).toBe('ok')
    expect(await insert('c', 'sideways')).toMatch(/check constraint/)
    expect(await insert('a title far too long', 'up')).toMatch(/posts_title_short/)
  })

  // Options that changed before the field was localized leave rows the new JSONB check
  // refuses. The migration must then fail as a whole and leave the table as it was.
  it('fails and rolls back when a row holds a value the current options no longer allow', async () => {
    await resetSchema(sql)
    await sql.unsafe('CREATE EXTENSION IF NOT EXISTS "pgcrypto";')
    const older = collection({
      slug: 'posts',
      fields: [field.text({ name: 'title', required: true }), field.select({ name: 'tone', options: [...OPTIONS, { label: 'Angry', value: 'angry' }] })]
    })
    await sql.unsafe(generateCreateTableSql(older))
    await sql.unsafe('INSERT INTO "posts" ("title", "tone") VALUES (\'a\', \'angry\')')

    const plan = generateSchemaSyncSql([posts(true)], await existingTables(sql), { defaultLocale: 'en' })
    expect(plan.isOk()).toBe(true)
    const applied = await sql.begin(async tx => await tx.unsafe(plan.isOk() ? plan.value.sql : ''))
      .then(() => 'ok', (e: Error) => e.message)
    expect(applied).toMatch(/check constraint .* is violated by some row/)
    const rows = await sql<Array<{ tone: unknown }>>`SELECT "tone" FROM "posts"`
    expect(rows.map(r => r.tone)).toEqual(['angry'])
  })
})
