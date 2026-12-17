import { createPool, closePool } from '@valencets/db'
import type { DbConfig } from '@valencets/db'
import { collection, field, generateCreateTableSql, hashPassword } from '@valencets/cms'
import { createTestApp } from '../integration/test-app.js'
import type { TestApp } from '../integration/test-app.js'
import { createAdminSql, getTestDbConfig } from '../integration/db-helpers.js'

const TEST_DB = 'valence_e2e_test'
const E2E_PORT = 3111

const INIT_SQL = `
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS "posts" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "title" TEXT NOT NULL,
  "slug" TEXT NOT NULL UNIQUE,
  "body" TEXT,
  "published" BOOLEAN DEFAULT false,
  "publishedAt" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "deleted_at" TIMESTAMPTZ
);

-- Drafts collection for scheduled publish; hidden so the dashboard and nav snapshots stay as they are
CREATE TABLE IF NOT EXISTS "articles" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "title" TEXT NOT NULL,
  "_status" TEXT NOT NULL DEFAULT 'draft',
  "publish_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "deleted_at" TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS "users" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "email" TEXT NOT NULL UNIQUE,
  "password_hash" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "role" TEXT NOT NULL DEFAULT 'editor',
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

CREATE TABLE IF NOT EXISTS "document_revisions" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "collection_slug" TEXT NOT NULL,
  "document_id" UUID NOT NULL,
  "revision_number" INT NOT NULL,
  "data" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE("collection_slug", "document_id", "revision_number")
);
`

const postsCollection = collection({
  slug: 'posts',
  timestamps: true,
  fields: [
    field.text({ name: 'title', required: true }),
    field.slug({ name: 'slug', required: true, unique: true, slugFrom: 'title' }),
    field.richtext({ name: 'body' }),
    field.boolean({ name: 'published' }),
    field.date({ name: 'publishedAt' })
  ]
})

const articlesCollection = collection({
  slug: 'articles',
  timestamps: true,
  versions: { drafts: true },
  admin: { hidden: true },
  fields: [
    field.text({ name: 'title', required: true })
  ]
})

const usersCollection = collection({
  slug: 'users',
  auth: true,
  timestamps: true,
  fields: [
    field.text({ name: 'name', required: true }),
    field.text({ name: 'role' })
  ]
})

// Drafts, a select and an array field: the list controls and array rows of #388 (admin-controls.spec.ts)
const tasksCollection = collection({
  slug: 'tasks',
  versions: { drafts: true },
  timestamps: true,
  fields: [
    field.text({ name: 'title', required: true }),
    field.select({
      name: 'priority',
      options: [
        { label: 'Low', value: 'low' },
        { label: 'Medium', value: 'medium' },
        { label: 'High', value: 'high' }
      ]
    }),
    field.array({
      name: 'steps',
      fields: [
        field.text({ name: 'label' }),
        field.boolean({ name: 'done' })
      ]
    })
  ]
})

const TASK_SEEDS: ReadonlyArray<readonly [string, string, string, string]> = [
  ['Draft low', 'low', 'draft', '[]'],
  ['Draft high', 'high', 'draft', '[]'],
  ['Published high', 'high', 'published', '[]'],
  // A draft: the array test waits for autosave, which a published document no longer gets.
  ['Array task', 'medium', 'draft', JSON.stringify([{ label: 'Plan', done: true }, { label: 'Build', done: false }])]
]

// An upload collection for the list's grid view (#388). Rows are seeded without files: the
// grid shows a file card for non-image types. 27 rows, so the list has a second page at 25.
const filesCollection = collection({
  slug: 'files',
  upload: true,
  timestamps: true,
  fields: []
})

const FILE_SEED_COUNT = 27

// A localized collection for the locale selector and tabs (#388). Hidden from the sidebar and
// dashboard so the visual snapshots stay as they are; its admin pages are reached by URL.
const pagesCollection = collection({
  slug: 'pages',
  timestamps: true,
  admin: { hidden: true },
  fields: [
    field.text({ name: 'title', required: true, localized: true }),
    field.text({ name: 'slug', required: true })
  ]
})

// Optional number, date and select fields for blank-fields.spec.ts. Hidden, and only that spec
// touches it, so other specs that click the first post or count tasks are not disturbed.
const eventsCollection = collection({
  slug: 'events',
  timestamps: true,
  admin: { hidden: true },
  fields: [
    field.text({ name: 'title', required: true }),
    field.number({ name: 'seats' }),
    field.date({ name: 'startsOn' }),
    field.select({ name: 'kind', options: [{ label: 'Talk', value: 'talk' }, { label: 'Walk', value: 'walk' }] })
  ]
})

// A drafts collection for the autosave test in blank-fields.spec.ts. Hidden, and only that spec touches it.
const memosCollection = collection({
  slug: 'memos',
  timestamps: true,
  versions: { drafts: true },
  admin: { hidden: true },
  fields: [
    field.text({ name: 'title', required: true }),
    field.number({ name: 'seats' }),
    field.date({ name: 'startsOn' })
  ]
})

// Fields with defaults for field-defaults.spec.ts. Hidden, and only that spec touches it.
const ticketsCollection = collection({
  slug: 'tickets',
  timestamps: true,
  admin: { hidden: true },
  fields: [
    field.text({ name: 'title', required: true }),
    field.select({ name: 'priority', required: true, defaultValue: 'normal', options: [{ label: 'Low', value: 'low' }, { label: 'Normal', value: 'normal' }, { label: 'High', value: 'high' }] }),
    field.number({ name: 'seats', defaultValue: 2 }),
    field.boolean({ name: 'open', defaultValue: true })
  ]
})

// Date fields for admin-dates.spec.ts. Hidden, and only that spec touches it.
const appointmentsCollection = collection({
  slug: 'appointments',
  timestamps: true,
  admin: { hidden: true },
  fields: [
    field.text({ name: 'title', required: true }),
    field.date({ name: 'startsAt' }),
    field.array({ name: 'stops', fields: [field.text({ name: 'label' }), field.date({ name: 'at' })] })
  ]
})

const localization = {
  defaultLocale: 'en',
  locales: [{ code: 'en', label: 'English' }, { code: 'es', label: 'Español' }]
}

const PAGE_SEEDS: ReadonlyArray<readonly [Record<string, string>, string]> = [
  [{ en: 'Harbour guide', es: 'Guía del puerto' }, 'harbour'],
  [{ en: 'Opening hours' }, 'hours'],
  [{ en: 'Ferry times', es: 'Horarios del ferry' }, 'ferry']
]

let app: TestApp | undefined

// Same PG* defaults as the integration suite (the `pnpm db:up` Postgres on localhost:55432).
export function e2eDbConfig (database: string): DbConfig {
  return { ...getTestDbConfig(database), max: 10, idle_timeout: 30 }
}

async function globalSetup (): Promise<() => Promise<void>> {
  // The server runs in this process. West of UTC, an admin that prints a stored date in the
  // server's zone shows 2026-12-01 as Nov 30, so the suite runs it there.
  process.env.TZ = 'America/Chicago'

  // Create test database
  const adminSql = createAdminSql()
  const existing = await adminSql`SELECT 1 FROM pg_database WHERE datname = ${TEST_DB}`
  if (existing.length > 0) {
    await adminSql`
      SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname = ${TEST_DB} AND pid <> pg_backend_pid()
    `
    await adminSql.unsafe(`DROP DATABASE ${TEST_DB}`)
  }
  await adminSql.unsafe(`CREATE DATABASE ${TEST_DB}`)
  await adminSql.end()

  // Create pool and initialize schema
  const pool = createPool(e2eDbConfig(TEST_DB))
  await pool.sql.unsafe(INIT_SQL)

  // Seed admin user
  const hashResult = await hashPassword('admin123')
  // throw is acceptable here — this is test bootstrap, not production code
  if (hashResult.isErr()) throw new Error('Failed to hash password')
  await pool.sql.unsafe(
    'INSERT INTO "users" ("email", "password_hash", "name", "role") VALUES ($1, $2, $3, $4)',
    ['admin@test.local', hashResult.value, 'Test Admin', 'admin']
  )

  // Seed a sample post
  await pool.sql.unsafe(
    'INSERT INTO "posts" ("title", "slug", "body", "published") VALUES ($1, $2, $3, $4)',
    ['Welcome Post', 'welcome-post', '<p>Hello from E2E tests!</p>', true]
  )

  await pool.sql.unsafe(generateCreateTableSql(tasksCollection))
  for (const seed of TASK_SEEDS) {
    await pool.sql.unsafe(
      'INSERT INTO "tasks" ("title", "priority", "_status", "steps") VALUES ($1, $2, $3, $4::jsonb)',
      [...seed]
    )
  }

  await pool.sql.unsafe(generateCreateTableSql(filesCollection))
  for (let i = 1; i <= FILE_SEED_COUNT; i++) {
    const name = `file-${String(i).padStart(2, '0')}.pdf`
    await pool.sql.unsafe(
      'INSERT INTO "files" ("filename", "mimeType", "filesize", "storedPath") VALUES ($1, $2, $3, $4)',
      [name, 'application/pdf', 1024, name]
    )
  }

  await pool.sql.unsafe(generateCreateTableSql(pagesCollection, true))
  for (const [title, slug] of PAGE_SEEDS) {
    // As text: the driver would encode a string parameter for a JSONB column a second time
    await pool.sql.unsafe('INSERT INTO "pages" ("title", "slug") VALUES ($1::text::jsonb, $2)', [JSON.stringify(title), slug])
  }

  await pool.sql.unsafe(generateCreateTableSql(eventsCollection))
  await pool.sql.unsafe(generateCreateTableSql(memosCollection))

  await pool.sql.unsafe(generateCreateTableSql(ticketsCollection))

  await pool.sql.unsafe(generateCreateTableSql(appointmentsCollection))
  await pool.sql.unsafe('INSERT INTO "appointments" ("title", "startsAt") VALUES ($1, $2::text::timestamptz)', ['Dentist at half three', '2026-12-01T03:30:00Z'])
  await pool.sql.unsafe('INSERT INTO "appointments" ("title", "startsAt") VALUES ($1, $2::text::timestamptz)', ['Physio at quarter past', '2026-12-03T09:15:30.250Z'])
  await pool.sql.unsafe('INSERT INTO "appointments" ("title", "stops") VALUES ($1, $2::text::jsonb)', ['Coach trip', JSON.stringify([{ label: 'Harbour', at: '2026-12-01T10:30:00.000Z' }])])

  // Start the CMS server
  app = createTestApp({
    pool,
    collections: [postsCollection, articlesCollection, usersCollection, tasksCollection, filesCollection, pagesCollection, eventsCollection, memosCollection, ticketsCollection, appointmentsCollection],
    secret: 'e2e-test-secret',
    localization
  })

  // Listen on fixed port for Playwright
  await new Promise<void>((resolve) => {
    app!.server.listen(E2E_PORT, () => {
      console.log(`E2E test server running on http://localhost:${E2E_PORT}`)
      resolve()
    })
  })

  // Return teardown function
  return async () => {
    console.log('Tearing down E2E test server...')
    if (app) await app.close()
    await closePool(pool)

    const teardownSql = createAdminSql()
    await teardownSql`
      SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname = ${TEST_DB} AND pid <> pg_backend_pid()
    `
    await teardownSql.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB}`)
    await teardownSql.end()
    console.log('E2E teardown complete.')
  }
}

// Playwright requires default export for globalSetup
export default globalSetup
