# @valencets/cms

> See the [CMS Guide on the wiki](https://github.com/valencets/valence/wiki/Packages:-Cms) for the latest documentation.

Schema-driven CMS for Valence. Define a schema, get a database, admin interface, REST API, validation, auth, and media uploads out of the box.

## Quick Start

```typescript
import { buildCms, collection, field, global } from '@valencets/cms'
import { createPool } from '@valencets/db'

const pool = createPool({ host: 'localhost', port: 5432, database: 'myapp', username: 'postgres', password: '', max: 10, idle_timeout: 20, connect_timeout: 10 })

const result = buildCms({
  db: pool,
  secret: process.env.CMS_SECRET,
  uploadDir: './uploads',
  collections: [
    collection({
      slug: 'posts',
      labels: { singular: 'Post', plural: 'Posts' },
      fields: [
        field.text({ name: 'title', required: true }),
        field.slug({ name: 'slug', required: true, unique: true }),
        field.textarea({ name: 'body' }),
        field.boolean({ name: 'published' }),
        field.select({
          name: 'status',
          options: [
            { label: 'Draft', value: 'draft' },
            { label: 'Published', value: 'published' }
          ]
        }),
        field.date({ name: 'publishedAt' }),
        field.relation({ name: 'author', relationTo: 'users' }),
        field.group({
          name: 'seo',
          fields: [
            field.text({ name: 'metaTitle' }),
            field.textarea({ name: 'metaDescription' })
          ]
        })
      ]
    }),

    collection({
      slug: 'users',
      auth: true,
      fields: [
        field.text({ name: 'name', required: true })
      ]
    }),

    collection({
      slug: 'media',
      upload: true,
      fields: [
        field.text({ name: 'alt' })
      ]
    })
  ],
  globals: [
    global({
      slug: 'site-settings',
      label: 'Site Settings',
      fields: [
        field.text({ name: 'siteName', required: true }),
        field.textarea({ name: 'siteDescription' })
      ]
    })
  ]
})

if (result.isErr()) {
  console.error('CMS init failed:', result.error.message)
  process.exit(1)
}

const cms = result.value
// cms.api        — Local API (find, create, update, delete)
// cms.restRoutes — Auto-generated REST endpoints
// cms.adminRoutes — Server-rendered admin panel
// cms.collections — Collection registry
// cms.globals     — Global registry
```

## Schema

### Collections

Collections are database-backed document types. Each collection gets a PostgreSQL table, Zod validation, REST endpoints, and admin UI.

```typescript
import { collection, field } from '@valencets/cms'

const pages = collection({
  slug: 'pages',                              // Table name, URL path segment
  labels: { singular: 'Page', plural: 'Pages' }, // Admin UI labels (optional)
  timestamps: true,                           // created_at, updated_at (default true)
  auth: false,                                // Enable auth (auto-adds email, password_hash)
  upload: false,                              // Enable media uploads (auto-adds file fields)
  fields: [/* ... */]
})
```

### Field Types (v0.1)

| Factory | PG Type | Zod Type | Options |
|---------|---------|----------|---------|
| `field.text()` | `TEXT` | `z.string()` | `minLength`, `maxLength` |
| `field.textarea()` | `TEXT` | `z.string()` | `minLength`, `maxLength` |
| `field.number()` | `INTEGER`/`NUMERIC` | `z.number()`, whole unless `hasDecimals` | `min`, `max`, `hasDecimals` |
| `field.boolean()` | `BOOLEAN` | `z.boolean()` | — |
| `field.select()` | `TEXT` + CHECK | `z.enum()` | `options: [{label, value}]`, `hasMany` |
| `field.date()` | `TIMESTAMPTZ` | ISO 8601 date string | — |
| `field.slug()` | `TEXT` | `z.string()` | `slugFrom` (auto-generate from field) |
| `field.media()` | `UUID` FK | `z.string().uuid()` | `relationTo` |
| `field.relation()` | `UUID` FK | `z.string().uuid()` | `relationTo`, `hasMany` |
| `field.group()` | `JSONB` | nested object | `fields: [...]` |

All fields share base options: `name` (required), `required`, `unique`, `index`, `defaultValue`, `hidden`, `localized`, `label`.

`defaultValue` fills a field that a create (Local API, REST, GraphQL, admin) leaves out, before validation, and starts the admin new form on it. A value you send wins, `null` and `''` included; updates never fill defaults. It applies to top-level fields and those inside row, tabs and collapsible, not to group, array or block children or passwords, and it is not written into the table DDL.

### Globals

Singleton documents (site settings, navigation, footer). One row per global.

```typescript
import { global, field } from '@valencets/cms'

const siteSettings = global({
  slug: 'site-settings',
  label: 'Site Settings',
  fields: [
    field.text({ name: 'siteName', required: true }),
    field.textarea({ name: 'siteDescription' })
  ]
})
```

### Type Inference

Extract TypeScript types from field definitions at the type level:

```typescript
import type { InferFieldsType } from '@valencets/cms'

const postFields = [
  field.text({ name: 'title' }),
  field.number({ name: 'order' }),
  field.boolean({ name: 'active' })
] as const

type Post = InferFieldsType<typeof postFields>
// { title: string, order: number, active: boolean }
```

## Local API

Direct function calls for server-side operations. All methods return `ResultAsync<T, CmsError>`.

```typescript
const cms = buildCms(config).unwrap()
const api = cms.api

// Find all
const posts = await api.find({ collection: 'posts' })

// Find with filters
const published = await api.find({
  collection: 'posts',
  where: { published: true },
  limit: 10
})

// Find by ID. On a collection with `versions: { drafts: true }` this returns
// published documents only; pass includeDrafts to read a draft.
const post = await api.findByID({ collection: 'posts', id: 'uuid-here' })
const draft = await api.findByID({ collection: 'posts', id: 'uuid-here', includeDrafts: true })

// Create
const newPost = await api.create({
  collection: 'posts',
  data: { title: 'Hello', slug: 'hello' }
})

// Update
const updated = await api.update({
  collection: 'posts',
  id: 'uuid-here',
  data: { title: 'Updated' }
})

// Every create and update is checked against the fields, as REST checks it: a create the
// whole document, an update only the fields it sends. A refusal is an INVALID_INPUT error,
// "Validation failed: title: Required", and nothing is written. Pass arrays and objects
// (multiselect, array, blocks, group, json) as values, not JSON text.
const refused = await api.create({ collection: 'posts', data: { title: '', slug: 'empty' } })

// Delete (soft delete)
const deleted = await api.delete({ collection: 'posts', id: 'uuid-here' })

// Count
const count = await api.count({ collection: 'posts' })

// Globals
const settings = await api.findGlobal({ slug: 'site-settings' })
const updatedSettings = await api.updateGlobal({
  slug: 'site-settings',
  data: { siteName: 'New Name' }
})
```

## REST API

Auto-generated JSON endpoints per collection. Requires `Content-Type: application/json` on mutating requests.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/:collection` | List documents |
| `POST` | `/api/:collection` | Create document (Zod validated) |
| `GET` | `/api/:collection/:id` | Get document by ID |
| `PATCH` | `/api/:collection/:id` | Update document (Zod validated) |
| `DELETE` | `/api/:collection/:id` | Soft delete document |

### Drafts

On a collection with `versions: { drafts: true }`, both `GET` endpoints return published
documents only. Add `?draft=true` to include drafts; it takes effect only for a request with a
valid CMS session, so a collection whose `read` access is open to the public never shows its
drafts to anonymous callers. `POST ?draft=true` saves a draft, `PATCH ?publish=true` publishes.

A draft with a `publish_at` timestamp is published once that time passes, by
`startPublishScheduler(pool, cms.collections, intervalMs)`. `valence dev` and `valence start` run it
for you (every 60 s; `scheduledPublish: { enabled: false }` in `valence.config.ts` turns it off,
`intervalMs` changes the interval); an app that calls `buildCms` itself starts it and calls
`stop()` on shutdown. It publishes with one `UPDATE` per collection, so the publish hooks do not
run and no revision is written.

Schedule a draft over REST with `publish_at`, an ISO 8601 time with a zone:

```bash
curl -X POST 'http://localhost:3000/api/posts?draft=true' \
  -H 'Content-Type: application/json' -b 'cms_session=...' \
  -d '{"title": "Launch", "publish_at": "2027-01-31T09:00:00Z"}'
# Move it, or take a published post back to draft and schedule it:
#   PATCH /api/posts/:id?draft=true   {"publish_at": "2027-02-01T09:00:00Z"}
# Cancel the schedule and keep the draft:
#   PATCH /api/posts/:id              {"publish_at": null}
```

The rules, the same for REST and the admin:

- Only on collections with `versions: { drafts: true }`; elsewhere `publish_at` gets 400.
- The time must be in the future. A past time gets 400 rather than publishing on the next
  check, because it is almost always a time zone slip. To publish now, publish. In the admin,
  the stored time sent back unchanged (to the minute) is kept even after it has passed, so
  Save Draft keeps working on a post the scheduler has not published yet. With the scheduler
  running, that kept time is already due, so the saved edit goes live at its next check; clear
  the time to keep the post a draft. REST makes no such exception: a `PATCH` that sends the
  stored past time back gets 400, so leave `publish_at` out of the body to keep it as it is.
- A schedule needs a draft save: `POST ?draft=true` or `PATCH ?draft=true`. With a publish
  (`POST` without `?draft=true`, `PATCH ?publish=true`) or a plain `PATCH`, a time gets 400.
- Publishing or unpublishing by hand clears `publish_at`.
- Access: the route's `create` (POST) or `update` (PATCH) access decides, the same check that
  lets a caller publish. There is no separate permission for scheduling.

In the admin, new and draft documents on a drafts collection have a "Publish at (UTC)" input.
The browser's `datetime-local` input has no time zone, so the admin reads it as UTC and says so.
Save Draft stores the time and the status badge shows it; Publish with a time set is refused
(clear the time to publish now); autosave never changes it. A published document shows no
input: unpublish it first. The Local API (`create` or `update` with `draft: true` and
`publish_at` in `data`) is trusted and does not run these checks.

### Auth Endpoints (when `auth: true` collection exists)

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/users/login` | Login (email + password, Zod validated) |
| `POST` | `/api/users/logout` | Logout (clears session cookie) |
| `GET` | `/api/users/me` | Current user (requires session) |

### Media Endpoints (when `uploadDir` configured with `upload: true` collection)

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/media/upload?collection=<slug>` | Upload a file and create its document (session required) |
| `GET` | `/media/:filename` | Serve uploaded file (public) |

The upload body is the raw file; its name goes in `X-Filename` (letters, digits, `.`, `_`, `-`).
The file is checked against the collection's `mimeTypes` and `maxFileSize` (10 MB at most),
stored under a random name, resized to `imageSizes` if set, and a document is created in the
upload collection with `filename`, `mimeType`, `filesize` and `storedPath`. The answer is `201`
with that metadata plus `id` and `collection`. `?collection=` may be left out when only one
collection has `upload` set.

```bash
curl -X POST 'http://localhost:3000/media/upload?collection=media' \
  -H 'Cookie: cms_session=<session id>' -H 'X-Filename: cat.png' \
  --data-binary @cat.png
# {"filename":"cat.png","storedPath":"3f…e1.png","mimeType":"image/png","filesize":1234,"id":"…","collection":"media"}
```

In the admin, a `field.media({ relationTo: 'media' })` field uploads to its `relationTo`
collection and stores the new document's id.

## Admin Panel

Server-rendered HTML admin interface. Auto-generated from registered collections.

- `/admin` — Dashboard with collection cards
- `/admin/:collection` — Document list with table
- `/admin/:collection/new` — Create form (CSRF protected, Zod validated)
- `/admin/:collection/:id/edit` — Edit form

### Localization

Pass `localization` to `buildCms` and mark fields `localized: true`. Create the tables with
`generateCreateTableSql(collection, true)`, so localized fields are JSONB columns holding one
value per locale (`{ "en": "Hello", "es": "Hola" }`).

```typescript
const cms = buildCms({
  db: pool,
  secret,
  collections: [pages],
  localization: {
    defaultLocale: 'en',
    locales: [{ code: 'en', label: 'English' }, { code: 'es', label: 'Español' }]
  }
})
```

For a collection with localized fields the admin works in one locale at a time, chosen with
`?locale=` (an unknown code falls back to the default): the list has a locale selector and shows
each value in that locale, falling back to the default locale; the edit form has locale tabs and
saves only that locale's values, leaving the other translations alone. The Local API does the
same with `locale` on `find`, `findByID`, `create` and `update`, and the REST API with `?locale=`.
Outside the admin, `localization.fallback: false` turns the fallback off: a field with no value in
the asked locale reads as `null`, and filters and sorts use that locale's own values only.

In a valence app, put the same `localization` block in `valence.config.ts`; `valence dev` and
`valence start` pass it to `buildCms`, and `valence migrate:generate` writes the JSONB columns.

`generateSchemaSyncSql(collections, existingTables, { defaultLocale })` is what that command
uses: given the columns already in the database (table to column to `data_type`), it returns the
SQL that creates missing tables, adds missing columns, and turns localized text columns into
JSONB, keeping each value under the default locale. It never drops or retypes anything else;
such differences come back in `notes`. A localized `select` keeps its options as a check on the
JSONB value: each locale's value must be one of them or null. Converting an existing select column
drops every check on that column alone (with a note in `notes`), and fails and rolls back if a row
holds a value that is no longer an option.

### Auth Protection

```typescript
const routes = createAdminRoutes(pool, collections, { requireAuth: true })
// All admin routes return 401 without valid session cookie
```

## Query Builder

Chainable query API wrapping PostgreSQL's parameterized queries via `sql.unsafe()`.

```typescript
const qb = createQueryBuilder(pool, registry)

// Chain operations
const result = await qb.query('posts')
  .where('published', 'equals', true)
  .where('status', 'not_equals', 'draft')
  .orderBy('created_at', 'desc')
  .limit(10)
  .all()

// Pagination
const page = await qb.query('posts')
  .where('published', true)
  .page(1, 10)
// Returns { docs, totalDocs, page, totalPages, limit, hasNextPage, hasPrevPage }

// Shorthand where (defaults to equals)
qb.query('posts').where('slug', 'hello-world').first()

// Include soft-deleted rows
qb.query('posts').withDeleted().all()
```

### Where Operators

`equals`, `not_equals`, `greater_than`, `less_than`, `greater_than_or_equal`, `less_than_or_equal`, `like`, `in`, `exists`

## Migrations

Generate PostgreSQL DDL from collection schemas.

```typescript
import { generateCreateTableSql, generateAlterTableSql, generateCreateTable } from '@valencets/cms'

// Generate CREATE TABLE
const sql = generateCreateTableSql(postsCollection)
// CREATE TABLE IF NOT EXISTS "posts" (
//   "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
//   "title" TEXT NOT NULL,
//   "slug" TEXT NOT NULL UNIQUE,
//   ...
//   "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
//   "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
//   "deleted_at" TIMESTAMPTZ
// );

// Generate ALTER TABLE for schema changes
const alterSql = generateAlterTableSql('posts', {
  added: [field.text({ name: 'subtitle' })],
  removed: ['old_field'],
  changed: [field.number({ name: 'price', hasDecimals: true })]
})

// Generate migration file (with name + up/down)
const migration = generateCreateTable(postsCollection)
// Returns Result<{ name: '1234_create_posts', up: 'CREATE TABLE...', down: 'DROP TABLE...' }, CmsError>
```

## Auth

Argon2id password hashing. Session-based authentication with secure cookie flags.

```typescript
import { hashPassword, verifyPassword, createSession, validateSession } from '@valencets/cms'

// Hash password
const hash = await hashPassword('my-password')
// Returns ResultAsync<string, CmsError>

// Verify password
const valid = await verifyPassword('my-password', hash)
// Returns ResultAsync<boolean, CmsError>

// Session management
const sessionId = await createSession(userId, pool)
const userId = await validateSession(sessionId, pool)
await destroySession(sessionId, pool)
```

### Session Cookies

- `HttpOnly` — not accessible to JavaScript
- `SameSite=Lax` — not sent on cross-site subrequests (POST, iframe, etc.)
- `Secure` — HTTPS only
- `Max-Age=7200` — 2 hour expiration

### Rate Limiting

Login endpoint rate-limited to 5 attempts per email per 15 minutes. Returns `429 Too Many Requests` when exceeded.

### CSRF Protection

Admin form POST handlers are protected with one-time CSRF tokens:
- GET renders a hidden `_csrf` field in the form
- POST validates the token (constant-time comparison)
- Each token belongs to the session (`cms_session` cookie) that loaded the page; another session's token is refused
- Login-page tokens are accepted only by the login form
- Tokens expire after 1 hour
- Each token is consumed on use, except by autosave, which reuses the edit form's token until the form is submitted
- At most 1,000 login-page tokens, and 100 tokens for each of 1,000 sessions, are kept; the oldest go first

## Access Control

Per-collection, per-operation access functions returning `boolean` or `WhereClause` for row-level security.

```typescript
import { collection, field } from '@valencets/cms'
import type { CollectionAccess } from '@valencets/cms'

const access: CollectionAccess = {
  create: ({ req }) => req?.headers['x-role'] === 'admin',
  read: () => ({ and: [{ field: 'published', operator: 'equals', value: true }] }),
  update: ({ req }) => req?.headers['x-role'] === 'admin',
  delete: ({ req }) => req?.headers['x-role'] === 'admin'
}
```

## Hooks

Lifecycle hooks for collections. Hooks execute sequentially. Return data to transform it through the chain, or `undefined` to pass through.

A create or update runs, in order: the fields' `beforeValidate`, the collection's `beforeValidate`, field validation, the collection's `beforeChange`, the fields' `beforeChange`, the write (inside `beforePublish`/`afterPublish` when publishing), the fields' `afterChange`, and the collection's `afterChange`. The `beforeValidate` hooks run before validation on every path (the REST API and the admin run them, validate what they return, and tell the Local API not to run them again), so a `beforeValidate` hook can fill in a required field, as in the slug example below. They see the input as sent: admin form values are strings. Custom routes can do the same with `runBeforeValidate(collection, data, id?)` and `api.create({ ..., skipBeforeValidate: true })`; the Local API still validates what they pass unless they also pass `skipValidation: true`.

The change hooks run inside the write's transaction: an error fails the write and rolls it back, and what the last `afterChange` returns is what the caller gets. They receive `args.db` (`findByID`, `find`, `update`, `lock`), bound to that transaction; its writes run no hooks. `lock(collection)` holds a per-collection lock until the transaction ends, so writes whose hooks read and then decide (a tree move) take turns. Take it before the hook writes any row, and when a hook locks several collections, in the same order everywhere; otherwise two writes can deadlock and Postgres fails one of them. Do not await slow side effects such as webhooks in them, as the transaction stays open until they finish.

```typescript
import type { CollectionHooks } from '@valencets/cms'

const hooks: CollectionHooks = {
  beforeValidate: [(args) => ({ ...args.data, slug: slugify(args.data.title) })],
  beforeChange: [],
  afterChange: [(args) => { notifyWebhook(args.data); return undefined }],
  beforeRead: [],
  afterRead: [],
  beforeDelete: [],
  afterDelete: []
}
```

## Plugins

Pure functional config transformers. Plugins receive the CMS config and return a modified version.

```typescript
import type { Plugin } from '@valencets/cms'

const seoPlugin: Plugin = (config) => ({
  ...config,
  collections: config.collections.map(col => ({
    ...col,
    fields: [
      ...col.fields,
      field.group({
        name: 'seo',
        fields: [
          field.text({ name: 'metaTitle' }),
          field.textarea({ name: 'metaDescription' })
        ]
      })
    ]
  }))
})

const cms = buildCms({
  ...config,
  plugins: [seoPlugin]
})
```

## Validation

Zod schemas generated from field definitions. `.safeParse()` only — never `.parse()`.

```typescript
import { generateZodSchema, generatePartialSchema } from '@valencets/cms'

const schema = generateZodSchema(postsCollection.fields)
const result = schema.safeParse({ title: 'Hello', slug: 'hello' })

if (!result.success) {
  console.log(result.error.issues)
}

// Partial schema for updates (all fields optional, types still validated)
const partialSchema = generatePartialSchema(postsCollection.fields)
partialSchema.safeParse({ title: 'Updated' }) // OK, slug not required
```

## Error Handling

All operations return `Result<T, CmsError>` or `ResultAsync<T, CmsError>`. No exceptions.

```typescript
import { CmsErrorCode } from '@valencets/cms'

const result = await api.findByID({ collection: 'posts', id: 'missing' })
result.match(
  (doc) => console.log('Found:', doc),
  (err) => {
    // err.code is one of:
    // NOT_FOUND, INVALID_INPUT, PAYLOAD_TOO_LARGE, VALIDATION_FAILED,
    // DUPLICATE_SLUG, UNAUTHORIZED, FORBIDDEN, INTERNAL
    console.error(err.code, err.message)
  }
)
```

## Security

- **SQL injection** — All queries use parameterized values via `sql.unsafe()`. Identifiers validated against `[a-zA-Z][a-zA-Z0-9_-]*` regex and checked against collection schema before interpolation.
- **XSS** — All HTML output uses `escapeHtml()` (escapes `& < > " '`). No raw interpolation.
- **CSRF** — One-time, session-bound tokens with constant-time validation and 1-hour TTL on admin forms. REST API requires `Content-Type: application/json`.
- **Path traversal** — Media filenames validated against `[a-zA-Z0-9][a-zA-Z0-9._-]*`, resolved paths checked with `startsWith(uploadDir)`.
- **Auth** — Argon2id hashing, `HttpOnly; SameSite=Lax; Secure` cookies, rate limiting on login.
- **Input validation** — Zod schemas enforced on REST POST/PATCH and admin form POST.

## Module Map

```
packages/cms/src/
├── schema/          # collection(), global(), field.*, registry, type inference
├── validation/      # Zod schema generator, slug/email validators
├── db/              # Query builder, migration generator, SQL sanitization
├── access/          # Access control types and resolver
├── hooks/           # Lifecycle hook types and runner
├── auth/            # Password hashing, sessions, middleware, CSRF, rate limiting
├── api/             # Local API, REST API, HTTP utilities
├── admin/           # Server-rendered admin panel (layout, views, field renderers)
├── media/           # Upload/serve handlers, MIME detection
├── config/          # buildCms() entry point, plugin system
└── index.ts         # Package barrel export
```

## Testing

```bash
pnpm --filter=@valencets/cms test
```
