import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import supertest from 'supertest'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql, startPublishScheduler, createCollectionRegistry } from '@valencets/cms'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// publish_at could only be set through the Local API: REST stripped it and the
// admin form had no input. Real Postgres, real HTTP: a schedule set through
// REST or the admin is stored, checked, and published by the scheduler.

const TEST_DB = 'valence_publish_at_integration_test'
const FUTURE = '2099-01-01T09:00:00.000Z'

// Only an editor may create or update, so only an editor may publish or schedule.
const isEditor = ({ req }: { req?: { headers: Record<string, string> } | undefined }): boolean =>
  req?.headers['x-role'] === 'editor'

const postsCollection = collection({
  slug: 'posts',
  versions: { drafts: true },
  access: { read: () => true, create: isEditor, update: isEditor, delete: isEditor },
  timestamps: true,
  fields: [field.text({ name: 'title', required: true })]
})

const notesCollection = collection({
  slug: 'notes',
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  timestamps: true,
  fields: [field.text({ name: 'title', required: true })]
})

interface Row { readonly _status: string, readonly publish_at: Date | null, readonly title: string }

let pool: DbPool
let app: TestApp
let request: supertest.Agent

beforeAll(async () => {
  const adminSql = createAdminSql()
  const existing = await adminSql`SELECT 1 FROM pg_database WHERE datname = ${TEST_DB}`
  if (existing.length > 0) {
    await adminSql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${TEST_DB} AND pid <> pg_backend_pid()`
    await adminSql.unsafe(`DROP DATABASE ${TEST_DB}`)
  }
  await adminSql.unsafe(`CREATE DATABASE ${TEST_DB}`)
  await adminSql.end()

  pool = createPool(getTestDbConfig(TEST_DB))
  await pool.sql.unsafe('CREATE EXTENSION IF NOT EXISTS "pgcrypto";')
  await pool.sql.unsafe(generateCreateTableSql(postsCollection))
  await pool.sql.unsafe(generateCreateTableSql(notesCollection))
  await pool.sql.unsafe(`CREATE TABLE IF NOT EXISTS "document_revisions" (
    "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    "collection_slug" TEXT NOT NULL,
    "document_id" UUID NOT NULL,
    "revision_number" INTEGER NOT NULL,
    "data" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE("collection_slug", "document_id", "revision_number")
  )`)

  app = await startTestApp({ pool, collections: [postsCollection, notesCollection], requireAuth: false })
  request = supertest.agent(app.server)
}, DB_HOOK_TIMEOUT_MS)

afterAll(async () => {
  await app.close()
  await closePool(pool)
  const adminSql = createAdminSql()
  await adminSql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${TEST_DB} AND pid <> pg_backend_pid()`
  await adminSql.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`)
  await adminSql.end()
}, DB_HOOK_TIMEOUT_MS)

beforeEach(async () => {
  await pool.sql.unsafe('DELETE FROM "posts"')
  await pool.sql.unsafe('DELETE FROM "notes"')
})

async function rowOf (id: string): Promise<Row | undefined> {
  const rows = await pool.sql.unsafe<Row[]>('SELECT "_status", "publish_at", "title" FROM "posts" WHERE id = $1', [id])
  return rows[0]
}

async function insertPost (status: 'draft' | 'published', publishAt: string | null = null): Promise<string> {
  const rows = await pool.sql.unsafe<{ id: string }[]>(
    'INSERT INTO "posts" ("title", "_status", "publish_at") VALUES ($1, $2, $3) RETURNING id',
    ['Seed', status, publishAt]
  )
  return rows[0]!.id
}

function iso (value: Date | null | undefined): string | null {
  return value instanceof Date ? value.toISOString() : null
}

describe('REST: publish_at', () => {
  it('POST ?draft=true stores the schedule on a new draft', async () => {
    const res = await request.post('/api/posts?draft=true').set('x-role', 'editor')
      .send({ title: 'Later', publish_at: '2099-01-01T11:00:00+02:00' })

    expect(res.status).toBe(201)
    const row = await rowOf(res.body.id)
    expect(row?._status).toBe('draft')
    expect(iso(row?.publish_at)).toBe(FUTURE)
  })

  it('who may not publish may not schedule', async () => {
    const res = await request.post('/api/posts?draft=true').send({ title: 'Sneaky', publish_at: FUTURE })

    expect(res.status).toBe(401)
    const count = await pool.sql.unsafe<{ n: number }[]>('SELECT COUNT(*)::int AS n FROM "posts"')
    expect(count[0]!.n).toBe(0)
  })

  it('PATCH without update rights leaves the schedule alone', async () => {
    const id = await insertPost('draft', FUTURE)
    const res = await request.patch(`/api/posts/${id}?draft=true`).send({ publish_at: null })

    expect(res.status).toBe(401)
    expect(iso((await rowOf(id))?.publish_at)).toBe(FUTURE)
  })

  it('PATCH ?draft=true schedules a published post and takes it back to draft', async () => {
    const id = await insertPost('published')
    const res = await request.patch(`/api/posts/${id}?draft=true`).set('x-role', 'editor').send({ publish_at: FUTURE })

    expect(res.status).toBe(200)
    const row = await rowOf(id)
    expect(row?._status).toBe('draft')
    expect(iso(row?.publish_at)).toBe(FUTURE)
  })

  it('PATCH with null cancels a schedule', async () => {
    const id = await insertPost('draft', FUTURE)
    const res = await request.patch(`/api/posts/${id}`).set('x-role', 'editor').send({ publish_at: null })

    expect(res.status).toBe(200)
    expect((await rowOf(id))?.publish_at).toBeNull()
  })

  it('a past time is refused and nothing changes', async () => {
    const id = await insertPost('draft', FUTURE)
    const res = await request.patch(`/api/posts/${id}?draft=true`).set('x-role', 'editor').send({ publish_at: '2000-01-01T00:00:00Z' })

    expect(res.status).toBe(400)
    expect(res.body.error).toContain('future')
    expect(iso((await rowOf(id))?.publish_at)).toBe(FUTURE)
  })

  it('publish_at on a collection without drafts is refused, not dropped', async () => {
    const res = await request.post('/api/notes').send({ title: 'Note', publish_at: FUTURE })

    expect(res.status).toBe(400)
    const count = await pool.sql.unsafe<{ n: number }[]>('SELECT COUNT(*)::int AS n FROM "notes"')
    expect(count[0]!.n).toBe(0)
  })

  it('publishing or unpublishing by hand cancels a pending schedule', async () => {
    const published = await insertPost('draft', FUTURE)
    const pub = await request.patch(`/api/posts/${published}?publish=true`).set('x-role', 'editor').send({})
    expect(pub.status).toBe(200)
    expect(await rowOf(published)).toMatchObject({ _status: 'published', publish_at: null })

    // A stale schedule on a live post would republish it right after an unpublish.
    const stale = await insertPost('published', '2000-01-01T00:00:00Z')
    const unpub = await request.post(`/api/posts/${stale}/unpublish`).set('x-role', 'editor')
    expect(unpub.status).toBe(200)
    expect(await rowOf(stale)).toMatchObject({ _status: 'draft', publish_at: null })
  })

  it('a schedule set through REST is published by the scheduler once it is due', async () => {
    const res = await request.post('/api/posts?draft=true').set('x-role', 'editor').send({ title: 'Soon', publish_at: FUTURE })
    expect(res.status).toBe(201)
    // Make it due without waiting: REST rightly refuses a time that has passed.
    await pool.sql.unsafe('UPDATE "posts" SET "publish_at" = NOW() - INTERVAL \'1 second\' WHERE id = $1', [res.body.id])

    const registry = createCollectionRegistry()
    registry.register(postsCollection)
    const scheduler = startPublishScheduler(pool, registry, 50)
    await new Promise(resolve => setTimeout(resolve, 400))
    scheduler.stop()

    expect(await rowOf(res.body.id)).toMatchObject({ _status: 'published', publish_at: null })
    const live = await request.get(`/api/posts/${res.body.id}`)
    expect(live.status).toBe(200)
  })
})

describe('admin form: publish_at', () => {
  async function csrf (path: string): Promise<string> {
    const page = await request.get(path)
    return /name="_csrf" value="([^"]+)"/.exec(page.text)?.[1] ?? ''
  }

  it('Save Draft schedules a new post, the time read as UTC', async () => {
    const token = await csrf('/admin/posts/new')
    const res = await request.post('/admin/posts/new').type('form')
      .send({ _csrf: token, _action: 'draft', title: 'From admin', publish_at: '2099-01-01T09:00' })

    expect(res.status).toBe(302)
    const rows = await pool.sql.unsafe<Row[]>('SELECT "_status", "publish_at", "title" FROM "posts" WHERE title = $1', ['From admin'])
    expect(rows[0]?._status).toBe('draft')
    expect(iso(rows[0]?.publish_at)).toBe(FUTURE)
  })

  it('the edit page shows the stored schedule', async () => {
    const id = await insertPost('draft', FUTURE)
    const page = await request.get(`/admin/posts/${id}/edit`)

    expect(page.text).toMatch(/name="publish_at"[^>]*value="2099-01-01T09:00"/)
    expect(page.text).toContain('2099-01-01 09:00 UTC')
  })

  it('Publish with a time set is refused and the draft stays scheduled', async () => {
    const id = await insertPost('draft', FUTURE)
    const token = await csrf(`/admin/posts/${id}/edit`)
    const res = await request.post(`/admin/posts/${id}/edit`).type('form')
      .send({ _csrf: token, _action: 'publish', title: 'Seed', publish_at: '2099-01-01T09:00' })

    expect(res.status).toBe(400)
    expect(await rowOf(id)).toMatchObject({ _status: 'draft' })
    expect(iso((await rowOf(id))?.publish_at)).toBe(FUTURE)
  })

  // The edit form sends the stored time back on every save; once it had passed,
  // every Save Draft failed until the editor cleared it (scheduler off or not yet run).
  it('Save Draft on a post whose schedule has passed saves the edit and keeps the time', async () => {
    const id = await insertPost('draft', '2000-01-01T09:00:30.000Z')
    const page = await request.get(`/admin/posts/${id}/edit`)
    const token = /name="_csrf" value="([^"]+)"/.exec(page.text)?.[1] ?? ''
    const shown = /name="publish_at"[^>]*value="([^"]*)"/.exec(page.text)?.[1]
    expect(shown).toBe('2000-01-01T09:00')

    const res = await request.post(`/admin/posts/${id}/edit`).type('form')
      .send({ _csrf: token, _action: 'draft', title: 'Edited late', publish_at: shown })

    expect(res.status).toBe(302)
    const row = await rowOf(id)
    expect(row).toMatchObject({ _status: 'draft', title: 'Edited late' })
    expect(iso(row?.publish_at)).toBe('2000-01-01T09:00:30.000Z')
  })

  it('Save Draft still refuses a different time that has passed', async () => {
    const id = await insertPost('draft', '2000-01-01T09:00:30.000Z')
    const token = await csrf(`/admin/posts/${id}/edit`)
    const res = await request.post(`/admin/posts/${id}/edit`).type('form')
      .send({ _csrf: token, _action: 'draft', title: 'Edited late', publish_at: '2000-01-02T09:00' })

    expect(res.status).toBe(400)
    expect(await rowOf(id)).toMatchObject({ title: 'Seed' })
  })

  it('a forged CSRF token cannot schedule', async () => {
    const id = await insertPost('draft')
    const res = await request.post(`/admin/posts/${id}/edit`).type('form')
      .send({ _csrf: 'forged', _action: 'draft', title: 'Seed', publish_at: '2099-01-01T09:00' })

    expect(res.status).toBe(403)
    expect((await rowOf(id))?.publish_at).toBeNull()
  })
})
