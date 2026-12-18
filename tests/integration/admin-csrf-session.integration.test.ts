import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import supertest from 'supertest'
import { createPool, closePool } from '@valencets/db'
import type { DbPool } from '@valencets/db'
import { collection, field, generateCreateTableSql, hashPassword } from '@valencets/cms'
import { startTestApp } from './test-app.js'
import type { TestApp } from './test-app.js'
import { createAdminSql, getTestDbConfig, DB_HOOK_TIMEOUT_MS } from './db-helpers.js'

// Quinn's probe, in real Postgres: a token from the public login page, or from another
// signed-in browser, must not delete a post in this session.

const TEST_DB = 'valence_admin_csrf_session_integration_test'
const PASSWORD = 'TestPass123!'

const posts = collection({
  slug: 'posts',
  fields: [
    field.text({ name: 'title', required: true })
  ]
})

const AUTH_SQL = `
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE TABLE IF NOT EXISTS "users" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "email" TEXT NOT NULL UNIQUE,
  "password_hash" TEXT NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "deleted_at" TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS "cms_sessions" (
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
  await pool.sql.unsafe(AUTH_SQL)
  await pool.sql.unsafe(generateCreateTableSql(posts))

  const hash = await hashPassword(PASSWORD)
  if (hash.isErr()) throw new Error('hash failed')
  for (const email of ['a@test.local', 'b@test.local']) {
    await pool.sql.unsafe('INSERT INTO "users" ("email", "password_hash") VALUES ($1, $2)', [email, hash.value])
  }

  app = await startTestApp({ pool, collections: [posts], requireAuth: true })
  request = supertest(app.server)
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

function csrfOf (html: string): string {
  const match = html.match(/name="_csrf" value="([^"]+)"/)
  if (match === null) throw new Error('no _csrf input on the page')
  return match[1]!
}

function sessionCookieOf (setCookie: string | string[] | undefined): string {
  const header = Array.isArray(setCookie) ? setCookie.join(';') : String(setCookie ?? '')
  const match = header.match(/cms_session=([0-9a-f-]{36})/)
  if (match === null) throw new Error('login set no session cookie')
  return `cms_session=${match[1]}`
}

/** Signs in through the admin login form, the way a browser does. */
async function signIn (email: string): Promise<string> {
  const loginPage = await request.get('/admin/login').expect(200)
  const res = await request
    .post('/admin/login')
    .type('form')
    .send({ _csrf: csrfOf(loginPage.text), email, password: PASSWORD })
    .redirects(0)
  expect(res.status).toBe(302)
  return sessionCookieOf(res.headers['set-cookie'])
}

async function seedPost (): Promise<string> {
  const rows = await pool.sql.unsafe('INSERT INTO "posts" ("title") VALUES ($1) RETURNING id', ['Keep me'])
  return String((rows[0] as { id: string }).id)
}

async function isDeleted (id: string): Promise<boolean> {
  const rows = await pool.sql.unsafe('SELECT deleted_at FROM "posts" WHERE id = $1', [id])
  return (rows[0] as { deleted_at: Date | null }).deleted_at !== null
}

async function deleteWith (id: string, token: string, cookie: string): Promise<number> {
  const res = await request
    .post(`/admin/posts/${id}/delete`)
    .set('Cookie', cookie)
    .type('form')
    .send({ _csrf: token })
    .redirects(0)
  return res.status
}

describe('admin CSRF tokens in real Postgres', () => {
  it('a login-page token does not delete a post', async () => {
    const cookieA = await signIn('a@test.local')
    const id = await seedPost()
    const loginToken = csrfOf((await request.get('/admin/login').expect(200)).text)

    expect(await deleteWith(id, loginToken, cookieA)).toBe(403)
    expect(await isDeleted(id)).toBe(false)
  })

  it("another session's token does not delete a post", async () => {
    const cookieA = await signIn('a@test.local')
    const cookieB = await signIn('b@test.local')
    const id = await seedPost()
    const tokenOfB = csrfOf((await request.get('/admin/posts/new').set('Cookie', cookieB).expect(200)).text)

    expect(await deleteWith(id, tokenOfB, cookieA)).toBe(403)
    expect(await isDeleted(id)).toBe(false)
  })

  it("the session's own token deletes the post", async () => {
    const cookieA = await signIn('a@test.local')
    const id = await seedPost()
    const token = csrfOf((await request.get(`/admin/posts/${id}/edit`).set('Cookie', cookieA).expect(200)).text)

    expect(await deleteWith(id, token, cookieA)).toBe(302)
    expect(await isDeleted(id)).toBe(true)
  })
})
