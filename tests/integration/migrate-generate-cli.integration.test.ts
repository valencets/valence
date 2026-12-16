import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import postgres from 'postgres'
import { createAdminSql, getTestDbConfig, isTestPostgresRunning, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// The real CLI against real Postgres. An app turns on localization in
// valence.config.ts and adds a collection; `valence migrate:generate` must
// write the migration (localized columns to JSONB, existing text kept under
// the default locale, the new table created), `valence migrate` must apply
// it, a second generate must find nothing to do, and `valence start` must
// serve the localized values per locale.

const DB = 'valence_migrate_gen_dev'
const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const BIN = join(ROOT, 'packages/valence/bin/valence.js')
const VALENCE_DIST = pathToFileURL(join(ROOT, 'packages/valence/dist/index.js')).href
const CMS_DIST = pathToFileURL(join(ROOT, 'packages/cms/dist/index.js')).href
const db = getTestDbConfig(DB)

// The table as a hand-written first migration made it, before localization.
const INIT_SQL = `
CREATE TABLE "pages" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "title" TEXT NOT NULL,
  "summary" TEXT,
  "order" INTEGER,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "deleted_at" TIMESTAMPTZ
);
INSERT INTO "pages" ("id", "title", "summary", "order")
VALUES ('00000000-0000-4000-8000-000000000001', 'Hello', 'First page', 1);
`

const CONFIG = `
import { defineConfig } from '${VALENCE_DIST}'
import { collection, field } from '${CMS_DIST}'

const open = { read: () => true }

export default defineConfig({
  db: { host: '${db.host}', port: ${db.port}, database: '${DB}', username: '${db.username}', password: '${db.password}' },
  server: { port: 3000 },
  localization: {
    defaultLocale: 'en',
    locales: [{ code: 'en', label: 'English' }, { code: 'es', label: 'Español' }]
  },
  collections: [
    collection({
      slug: 'pages',
      access: open,
      fields: [
        field.text({ name: 'title', required: true, localized: true }),
        field.textarea({ name: 'summary', localized: true }),
        field.number({ name: 'order' }),
        field.relation({ name: 'author', relationTo: 'authors' })
      ]
    }),
    collection({ slug: 'authors', access: open, fields: [field.text({ name: 'name', required: true })] })
  ]
})
`

function cliEnv (nodeEnv: string, port?: number): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: nodeEnv,
    ...(port === undefined ? {} : { PORT: String(port) }),
    CMS_SECRET: 'migrate-gen-secret-migrate-gen-secret',
    DB_HOST: db.host,
    DB_PORT: String(db.port),
    DB_NAME: DB,
    DB_NAME_DEV: DB,
    DB_USER: db.username,
    DB_PASSWORD: db.password
  }
}

function cli (dir: string, ...args: string[]): { status: number | null, out: string } {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: dir, env: cliEnv('development'), encoding: 'utf-8', timeout: 60_000 })
  return { status: r.status, out: `${r.stdout}${r.stderr}` }
}

async function freePort (): Promise<number> {
  return await new Promise((resolve) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

async function until (check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return check()
}

async function columnTypes (sql: postgres.Sql, table: string): Promise<Record<string, string>> {
  const rows = await sql<Array<{ column_name: string, data_type: string }>>`
    SELECT column_name, data_type FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = ${table}`
  return Object.fromEntries(rows.map(r => [r.column_name, r.data_type]))
}

describe.skipIf(!isTestPostgresRunning())('valence migrate:generate with localization', () => {
  let dir = ''
  let sql: postgres.Sql | undefined
  let server: ChildProcess | undefined

  beforeAll(async () => {
    const admin = createAdminSql()
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
    await admin.unsafe(`CREATE DATABASE ${DB}`)
    await admin.end()
    dir = mkdtempSync(join(tmpdir(), 'valence-migrate-gen-'))
    mkdirSync(join(dir, 'migrations'))
    writeFileSync(join(dir, 'package.json'), '{ "type": "module" }')
    writeFileSync(join(dir, 'migrations', '001-init.sql'), INIT_SQL)
    writeFileSync(join(dir, 'valence.config.ts'), CONFIG)
    sql = postgres({ host: db.host, port: db.port, database: DB, username: db.username, password: db.password, max: 2 })
  }, DB_HOOK_TIMEOUT_MS)

  afterAll(async () => {
    server?.kill('SIGKILL')
    await sql?.end()
    if (dir !== '') rmSync(dir, { recursive: true, force: true })
  }, DB_HOOK_TIMEOUT_MS)

  it('refuses to generate while a migration file is not applied yet', () => {
    const r = cli(dir, 'migrate:generate', 'localize')
    expect(r.status).toBe(1)
    expect(r.out).toContain('not applied yet; run "valence migrate" first')
    expect(readdirSync(join(dir, 'migrations'))).toEqual(['001-init.sql'])
  }, 60_000)

  it('writes the next numbered migration for the config changes', () => {
    expect(cli(dir, 'migrate').status).toBe(0)
    const r = cli(dir, 'migrate:generate', 'localize')
    expect(r.status, r.out).toBe(0)
    const file = join(dir, 'migrations', '002-localize.sql')
    expect(existsSync(file), r.out).toBe(true)
    const text = readFileSync(file, 'utf-8')
    expect(text).toContain('CREATE TABLE IF NOT EXISTS "authors"')
    expect(text).toContain('ALTER COLUMN "title" TYPE JSONB')
    expect(text.indexOf('CREATE TABLE IF NOT EXISTS "authors"')).toBeLessThan(text.indexOf('REFERENCES "authors"'))
    expect(r.out).toContain('002-localize.sql')
  }, 60_000)

  it('applies it: localized columns are JSONB and the old text is the default locale', async () => {
    const r = cli(dir, 'migrate')
    expect(r.status, r.out).toBe(0)
    const pages = await columnTypes(sql!, 'pages')
    expect(pages.title).toBe('jsonb')
    expect(pages.summary).toBe('jsonb')
    expect(pages.order).toBe('integer')
    expect(pages.author).toBe('uuid')
    expect(pages.search_vector).toBe('tsvector')
    expect((await columnTypes(sql!, 'authors')).name).toBe('text')
    const [row] = await sql!<Array<{ title: unknown, summary: unknown, search: boolean }>>`
      SELECT title, summary, search_vector @@ plainto_tsquery('english', 'hello') AS search FROM pages`
    expect(row).toEqual({ title: { en: 'Hello' }, summary: { en: 'First page' }, search: true })
  }, 60_000)

  it('finds nothing more to do on the next run', () => {
    const r = cli(dir, 'migrate:generate')
    expect(r.status, r.out).toBe(0)
    expect(r.out).toContain('no migration written')
    expect(readdirSync(join(dir, 'migrations')).sort()).toEqual(['001-init.sql', '002-localize.sql'])
  }, 60_000)

  it('valence start serves the localized value per locale', async () => {
    await sql!`UPDATE pages SET title = title || '{"es": "Hola"}'::jsonb`
    const port = await freePort()
    server = spawn(process.execPath, [BIN, 'start'], { cwd: dir, env: cliEnv('production', port), stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    server.stdout?.on('data', (c: Buffer) => { out += c.toString() })
    server.stderr?.on('data', (c: Buffer) => { out += c.toString() })
    expect(await until(() => out.includes('server running'), 20_000), out).toBe(true)

    const list = async (locale: string): Promise<Response> => await fetch(`http://127.0.0.1:${port}/api/pages?locale=${locale}`)
    const es = await list('es')
    expect(es.status).toBe(200)
    const [esDoc] = (await es.json() as { docs: Array<{ title: unknown, summary: unknown }> }).docs
    expect(esDoc?.title).toBe('Hola')
    // Spanish has no summary yet: reads fall back to the default locale.
    expect(esDoc?.summary).toBe('First page')
    const [enDoc] = (await (await list('en')).json() as { docs: Array<{ title: unknown }> }).docs
    expect(enDoc?.title).toBe('Hello')
    expect((await list('fr')).status).toBe(400)

    // One document by id takes ?locale the same way.
    const one = async (locale: string): Promise<Response> => await fetch(`http://127.0.0.1:${port}/api/pages/00000000-0000-4000-8000-000000000001?locale=${locale}`)
    const esOne = await (await one('es')).json() as { title: unknown, summary: unknown }
    expect(esOne.title).toBe('Hola')
    expect(esOne.summary).toBe('First page')
    expect((await one('fr')).status).toBe(400)
  }, 60_000)
})

// A fresh `valence init` project must already match its own config, so the
// first migrate:generate a user runs shows only their own changes.
describe.skipIf(!isTestPostgresRunning())('valence migrate:generate on a fresh init', () => {
  const NAME = 'valence_init_gen'
  let parent = ''

  async function dropDatabases (): Promise<void> {
    const admin = createAdminSql()
    await admin.unsafe(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`)
    await admin.unsafe(`DROP DATABASE IF EXISTS ${NAME}_dev WITH (FORCE)`)
    await admin.end()
  }

  beforeAll(async () => {
    await dropDatabases()
    parent = mkdtempSync(join(tmpdir(), 'valence-init-gen-'))
  }, DB_HOOK_TIMEOUT_MS)

  afterAll(async () => {
    await dropDatabases()
    if (parent !== '') rmSync(parent, { recursive: true, force: true })
  }, DB_HOOK_TIMEOUT_MS)

  it('finds nothing to generate', async () => {
    // Project name, database, host, port, user, password, server port,
    // framework, then create the databases, migrate and seed.
    const answers = [NAME, NAME, db.host, String(db.port), db.username, db.password, '3000', '1', 'y', 'y', 'y', 'n', 'n'].join('\n') + '\n'
    const init = spawnSync(process.execPath, [BIN, 'init', NAME, '--no-install', '--no-git'], {
      cwd: parent, input: answers, encoding: 'utf-8', timeout: 120_000, env: { PATH: process.env.PATH, HOME: process.env.HOME }
    })
    expect(init.status, `${init.stdout}${init.stderr}`).toBe(0)
    const dir = join(parent, NAME)
    // --no-install: point the project's @valencets/valence at this checkout.
    mkdirSync(join(dir, 'node_modules', '@valencets'), { recursive: true })
    symlinkSync(join(ROOT, 'packages/valence'), join(dir, 'node_modules', '@valencets', 'valence'))

    const r = spawnSync(process.execPath, [BIN, 'migrate:generate'], { cwd: dir, env: { PATH: process.env.PATH, HOME: process.env.HOME }, encoding: 'utf-8', timeout: 60_000 })
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
    expect(`${r.stdout}`).toContain('no migration written')
    expect(readdirSync(join(dir, 'migrations'))).toEqual(['001-init.sql'])
  }, 180_000)

  it('the scaffolded posts can be searched', async () => {
    const sql = postgres({ host: db.host, port: db.port, database: `${NAME}_dev`, username: db.username, password: db.password, max: 1 })
    const rows = await sql<Array<{ title: string }>>`
      SELECT title FROM posts WHERE search_vector @@ plainto_tsquery('english', 'welcome')`
    await sql.end()
    expect(rows.map(r => r.title)).toEqual(['Welcome to Valence'])
  }, 60_000)
})
