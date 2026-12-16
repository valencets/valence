import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import supertest from 'supertest'
import { Window } from 'happy-dom'
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// #390: an upload from the admin stored the multipart envelope as a file, created no
// document, and put the string "upload" in the media field, which then failed to save.

const TEST_DB = 'valence_media_upload_integration_test'
const PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const users = collection({ slug: 'users', auth: true, fields: [field.text({ name: 'name' })] })
const media = collection({
  slug: 'media',
  upload: true,
  access: { read: () => true },
  timestamps: true,
  fields: [field.text({ name: 'caption' })]
})
const posts = collection({
  slug: 'posts',
  timestamps: true,
  fields: [
    field.text({ name: 'title', required: true }),
    field.media({ name: 'cover', relationTo: 'media' })
  ]
})

const AUTH_SQL = `
CREATE TABLE "users" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "email" TEXT NOT NULL UNIQUE,
  "password_hash" TEXT NOT NULL,
  "name" TEXT,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "deleted_at" TIMESTAMPTZ
);
CREATE TABLE "cms_sessions" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "expires_at" TIMESTAMPTZ NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "deleted_at" TIMESTAMPTZ
);
`

let pool: DbPool
let app: TestApp
let request: supertest.Agent
let uploadDir: string
let sessionCookie: string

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
  await pool.sql.unsafe(AUTH_SQL)
  await pool.sql.unsafe(generateCreateTableSql(media))
  await pool.sql.unsafe(generateCreateTableSql(posts))

  const [user] = await pool.sql`INSERT INTO "users" ("email", "password_hash") VALUES ('a@example.com', 'x') RETURNING "id"`
  const [session] = await pool.sql`INSERT INTO "cms_sessions" ("user_id", "expires_at") VALUES (${user!.id as string}, NOW() + INTERVAL '1 hour') RETURNING "id"`
  sessionCookie = `cms_session=${session!.id as string}`

  uploadDir = mkdtempSync(join(tmpdir(), 'valence-media-integ-'))
  app = await startTestApp({ pool, collections: [users, media, posts], uploadDir, requireAuth: false })
  request = supertest.agent(app.server)
}, DB_HOOK_TIMEOUT_MS)

afterAll(async () => {
  await app.close()
  await closePool(pool)
  rmSync(uploadDir, { recursive: true, force: true })
  const adminSql = createAdminSql()
  await adminSql`
    SELECT pg_terminate_backend(pid) FROM pg_stat_activity
    WHERE datname = ${TEST_DB} AND pid <> pg_backend_pid()
  `
  await adminSql.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`)
  await adminSql.end()
}, DB_HOOK_TIMEOUT_MS)

beforeEach(async () => {
  await pool.sql.unsafe('DELETE FROM "posts"')
  await pool.sql.unsafe('DELETE FROM "media"')
})

function dropZoneEndpoint (html: string, fieldName: string): string {
  const window = new Window()
  window.document.body.innerHTML = html
  const zone = window.document.querySelector(`.media-drop-zone[data-field="${fieldName}"]`)
  return zone?.getAttribute('data-upload-endpoint') ?? ''
}

function formFields (html: string): Array<[string, string]> {
  const window = new Window()
  window.document.body.innerHTML = html
  const pairs: Array<[string, string]> = []
  for (const el of window.document.querySelectorAll('form.admin-form input[name], form.admin-form textarea[name]')) {
    const type = el.getAttribute('type') ?? 'text'
    if (type === 'file' || type === 'submit') continue
    pairs.push([el.getAttribute('name') ?? '', el.tagName === 'TEXTAREA' ? (el.textContent ?? '') : (el.getAttribute('value') ?? '')])
  }
  return pairs
}

describe('media upload from the admin (#390)', () => {
  it('the media field names its upload collection in the upload endpoint', async () => {
    const page = await request.get('/admin/posts/new')
    expect(dropZoneEndpoint(page.text, 'cover')).toBe('/media/upload?collection=media')
  })

  it('an upload creates a media document with the file fields and the file is served', async () => {
    const res = await request.post('/media/upload?collection=media')
      .set('Cookie', sessionCookie)
      .set('X-Filename', 'cat.png')
      .set('Content-Type', 'image/png')
      .send(PNG)

    expect(res.status).toBe(201)
    expect(res.body.id).toMatch(UUID_RE)
    expect(res.body.collection).toBe('media')

    const rows = await pool.sql`SELECT * FROM "media"`
    expect(rows).toHaveLength(1)
    const row = rows[0] as Record<string, unknown>
    expect(row.id).toBe(res.body.id)
    expect(row.filename).toBe('cat.png')
    expect(row.mimeType).toBe('image/png')
    expect(row.filesize).toBe(PNG.length)
    expect(readdirSync(uploadDir)).toContain(row.storedPath)

    const served = await request.get(`/media/${row.storedPath as string}`)
    expect(served.status).toBe(200)
    expect(Buffer.from(served.body as Buffer).equals(PNG)).toBe(true)
  })

  it('the id from the upload saves in a media field through the admin form', async () => {
    const uploaded = await request.post('/media/upload?collection=media')
      .set('Cookie', sessionCookie)
      .set('X-Filename', 'cat.png')
      .send(PNG)
    expect(uploaded.status).toBe(201)

    const page = await request.get('/admin/posts/new')
    const fields = formFields(page.text).filter(([name]) => name !== 'title' && name !== 'cover')
    const body = new URLSearchParams([...fields, ['title', 'With cover'], ['cover', uploaded.body.id as string]]).toString()
    const saved = await request.post('/admin/posts/new').set('Content-Type', 'application/x-www-form-urlencoded').send(body)

    expect(saved.text).not.toContain('Validation failed')
    expect(saved.status).toBe(302)
    const rows = await pool.sql`SELECT "title", "cover" FROM "posts"`
    expect(rows).toEqual([{ title: 'With cover', cover: uploaded.body.id }])
  })

  it('an upload without a session is refused and stores nothing', async () => {
    const res = await request.post('/media/upload?collection=media').set('X-Filename', 'cat.png').send(PNG)
    expect(res.status).toBe(401)
    expect(await pool.sql`SELECT 1 FROM "media"`).toHaveLength(0)
  })
})
