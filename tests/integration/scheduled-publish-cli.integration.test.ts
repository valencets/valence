import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import postgres from 'postgres'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import { createAdminSql, getTestDbConfig, isTestPostgresRunning, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// The real CLI against real Postgres: a draft whose publish_at has passed
// must be published while `valence start` or `valence dev` runs, and the
// process must shut down cleanly with the scheduler running.

// Ends in _dev and is passed as DB_NAME_DEV too, so `valence dev` (which
// appends the suffix to other names) uses the same database as `start`.
const DB = 'valence_sched_cli_dev'
const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const BIN = join(ROOT, 'packages/valence/bin/valence.js')
const VALENCE_DIST = pathToFileURL(join(ROOT, 'packages/valence/dist/index.js')).href
const CMS_DIST = pathToFileURL(join(ROOT, 'packages/cms/dist/index.js')).href
const db = getTestDbConfig(DB)

const posts = collection({
  slug: 'posts',
  fields: [field.text({ name: 'title' })],
  versions: { drafts: true }
})

interface Running {
  readonly child: ChildProcess
  readonly out: () => string
  readonly exit: Promise<number | null>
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

async function until (check: () => Promise<boolean> | boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await check()) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return await check()
}

function writeProject (dir: string, scheduledPublish: string): void {
  mkdirSync(join(dir, 'migrations'))
  writeFileSync(join(dir, 'package.json'), '{ "type": "module" }')
  writeFileSync(join(dir, 'migrations', '001-posts.sql'), generateCreateTableSql(posts))
  writeFileSync(join(dir, 'valence.config.ts'), `
import { defineConfig } from '${VALENCE_DIST}'
import { collection, field } from '${CMS_DIST}'

export default defineConfig({
  db: { host: '${db.host}', port: ${db.port}, database: '${DB}', username: '${db.username}', password: '${db.password}' },
  server: { port: 3000 },
  collections: [
    collection({ slug: 'posts', fields: [field.text({ name: 'title' })], versions: { drafts: true } })
  ],
  scheduledPublish: ${scheduledPublish}
})
`)
}

async function launch (command: 'start' | 'dev', dir: string): Promise<Running> {
  const child = spawn(process.execPath, [BIN, command], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: command === 'start' ? 'production' : 'development',
      PORT: String(await freePort()),
      CMS_SECRET: 'sched-test-secret-sched-test-secret',
      DB_HOST: db.host,
      DB_PORT: String(db.port),
      DB_NAME: DB,
      DB_NAME_DEV: DB,
      DB_USER: db.username,
      DB_PASSWORD: db.password
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let text = ''
  child.stdout?.on('data', (chunk: Buffer) => { text += chunk.toString() })
  child.stderr?.on('data', (chunk: Buffer) => { text += chunk.toString() })
  const exit = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))
  const up = await until(() => text.includes('server running'), 20_000)
  if (!up) {
    child.kill('SIGKILL')
    throw new Error(`valence ${command} did not start:\n${text}`)
  }
  return { child, out: () => text, exit }
}

async function statusOf (sql: postgres.Sql, title: string): Promise<string | undefined> {
  const rows = await sql<Array<{ _status: string }>>`SELECT "_status" FROM posts WHERE title = ${title}`
  return rows[0]?._status
}

describe.skipIf(!isTestPostgresRunning())('scheduled publish under the valence CLI', () => {
  let dir = ''
  let running: Running | undefined
  let sql: postgres.Sql | undefined

  beforeEach(async () => {
    const admin = createAdminSql()
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
    await admin.unsafe(`CREATE DATABASE ${DB}`)
    await admin.end()
    dir = mkdtempSync(join(tmpdir(), 'valence-sched-cli-'))
  }, DB_HOOK_TIMEOUT_MS)

  afterEach(async () => {
    if (running && running.child.exitCode === null) running.child.kill('SIGKILL')
    running = undefined
    if (sql) await sql.end()
    sql = undefined
    rmSync(dir, { recursive: true, force: true })
  })

  async function seed (): Promise<postgres.Sql> {
    const conn = postgres({ ...db, database: DB, max: 1 })
    await conn`INSERT INTO posts (title, "_status", publish_at) VALUES ('due', 'draft', NOW() - INTERVAL '1 minute')`
    await conn`INSERT INTO posts (title, "_status", publish_at) VALUES ('later', 'draft', NOW() + INTERVAL '1 hour')`
    return conn
  }

  const commands = [
    { command: 'start', signal: 'SIGTERM' },
    { command: 'dev', signal: 'SIGINT' }
  ] as const

  it.each(commands)('valence $command publishes a draft whose publish_at has passed, then shuts down cleanly', async ({ command, signal }) => {
    writeProject(dir, '{ intervalMs: 1000 }')
    running = await launch(command, dir)
    sql = await seed()
    const conn = sql

    const published = await until(async () => (await statusOf(conn, 'due')) === 'published', 8_000)
    expect(published, running.out()).toBe(true)
    expect(await statusOf(conn, 'later')).toBe('draft')
    expect(running.out()).toContain('Scheduled publish: checking posts every 1s')

    running.child.kill(signal)
    expect(await running.exit).toBe(0)
    expect(running.out()).not.toContain('Scheduled publish failed')
  }, 60_000)

  it('valence start leaves drafts alone when scheduledPublish is off', async () => {
    writeProject(dir, '{ enabled: false, intervalMs: 1000 }')
    running = await launch('start', dir)
    sql = await seed()

    await new Promise((resolve) => setTimeout(resolve, 3_000))
    expect(await statusOf(sql, 'due')).toBe('draft')
    expect(running.out()).not.toContain('Scheduled publish')

    running.child.kill('SIGTERM')
    expect(await running.exit).toBe(0)
  }, 60_000)
})
