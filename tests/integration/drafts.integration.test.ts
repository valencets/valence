import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import supertest from 'supertest'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql } from '@valencets/cms'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// #376: with versions.drafts, a document saved as a draft must be reachable again by ID
// (open, edit, publish, delete) and listed in the admin. Public reads stay published-only.

const TEST_DB = 'valence_drafts_integration_test'

const postsCollection = collection({
  slug: 'posts',
  labels: { singular: 'Post', plural: 'Posts' },
  versions: { drafts: true },
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
  timestamps: true,
  fields: [
    field.text({ name: 'title', required: true })
  ]
})

let pool: DbPool
let app: TestApp
let request: supertest.Agent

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
  await pool.sql.unsafe(generateCreateTableSql(postsCollection))

  app = await startTestApp({ pool, collections: [postsCollection], requireAuth: false })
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

beforeEach(async () => {
  await pool.sql.unsafe('DELETE FROM "posts"')
})

async function createDraft (title: string): Promise<string> {
  const created = await app.cms.api.create({ collection: 'posts', data: { title }, draft: true })
  if (created.isErr()) throw new Error(created.error.message)
  return String(created.value.id)
}

describe('draft documents (#376)', () => {
  it('a draft can be updated by ID', async () => {
    const id = await createDraft('First')

    const updated = await app.cms.api.update({ collection: 'posts', id, data: { title: 'Second' }, draft: true })

    expect(updated.isOk() && updated.value.title).toBe('Second')
  })

  it('a draft can be published by ID', async () => {
    const id = await createDraft('To publish')

    const published = await app.cms.api.update({ collection: 'posts', id, data: {}, publish: true })

    expect(published.isOk() && published.value._status).toBe('published')
  })

  it('a draft can be deleted by ID', async () => {
    const id = await createDraft('To delete')

    const deleted = await app.cms.api.delete({ collection: 'posts', id })

    expect(deleted.isOk()).toBe(true)
    const [row] = await pool.sql`SELECT deleted_at FROM "posts" WHERE id = ${id}`
    expect(row?.deleted_at).not.toBeNull()
  })

  it('the admin lists the draft and opens its edit page', async () => {
    const id = await createDraft('Admin draft')

    const list = await request.get('/admin/posts')
    expect(list.status).toBe(200)
    expect(list.text).toContain('Admin draft')

    const edit = await request.get(`/admin/posts/${id}/edit`)
    expect(edit.status).toBe(200)
    expect(edit.text).toContain('Admin draft')
  })

  // The edit form never posts _status; a rejected save used to show a published
  // document as a Draft, without its Unpublish button.
  it('a rejected admin edit of a published post still shows it as published', async () => {
    const id = await createDraft('Live post')
    const published = await app.cms.api.update({ collection: 'posts', id, data: {}, publish: true })
    expect(published.isOk()).toBe(true)

    const res = await request
      .post(`/admin/posts/${id}/edit`)
      .type('form')
      .send({ _csrf: 'not-a-token', title: 'Changed' })

    expect(res.status).toBe(403)
    expect(res.text).toContain('status-badge status-published')
    expect(res.text).not.toContain('status-badge status-draft')
    expect(res.text).toContain(`/admin/posts/${id}/unpublish`)
  })

  // Lead from review: the editor runs autosave on published documents too, and
  // the autosave route updated the live row, so half-typed edits went public.
  it('autosave on a published post does not change what the public reads', async () => {
    const id = await createDraft('Live title')
    const published = await app.cms.api.update({ collection: 'posts', id, data: {}, publish: true })
    expect(published.isOk()).toBe(true)
    // A published page shows no <val-autosave>, so take the form's own token: an
    // empty one would stop at the CSRF check (403) and never reach the status guard.
    const edit = await request.get(`/admin/posts/${id}/edit`)
    const token = /name="_csrf" value="([^"]+)"/.exec(edit.text)?.[1] ?? ''
    expect(token).not.toBe('')

    const res = await request.post(`/admin/posts/${id}/autosave`).type('form').send({ _csrf: token, title: 'Half-typed tit' })

    expect(res.status).toBe(409)
    expect(res.body.error).toContain('published')
    const pub = await request.get(`/api/posts/${id}`)
    expect(pub.status).toBe(200)
    expect(pub.body.title ?? pub.body.data?.title).toBe('Live title')
  })

  it('autosave still saves a draft', async () => {
    const id = await createDraft('Draft title')
    const edit = await request.get(`/admin/posts/${id}/edit`)
    const token = /<val-autosave[^>]*csrf-token="([^"]+)"/.exec(edit.text)?.[1] ?? ''

    const res = await request.post(`/admin/posts/${id}/autosave`).type('form').send({ _csrf: token, title: 'Draft title 2' })

    expect(res.status).toBe(200)
    const row = await app.cms.api.findByID({ collection: 'posts', id, includeDrafts: true })
    expect(row.isOk() && row.value?.title).toBe('Draft title 2')
  })

  it('public REST reads by ID still hide drafts', async () => {
    const id = await createDraft('Hidden')

    const res = await request.get(`/api/posts/${id}`)

    expect(res.status).toBe(404)
  })
})
