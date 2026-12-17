# Using Valence

How a Valence app is put together and run, from `init` to production. For working on the framework itself, see [GETTING-STARTED.md](GETTING-STARTED.md).

## What you need

- Node 22 or newer. npm comes with Node; pnpm and yarn work too.
- Postgres 16 that your machine can reach. The Postgres client tools (`createdb`, `psql`) are not needed. Docker is the quickest way to get Postgres:

  ```bash
  docker run -d --name valence-pg -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgres:16
  ```

## Create a project

```bash
npx @valencets/valence init my-site
```

The wizard asks for the project name, the database host, port, name, user and password, the server port and a frontend option. Press Enter to keep a default. Then it:

1. writes the project (`valence.config.ts`, `.env`, `migrations/001-init.sql`, `src/`, `public/`)
2. installs dependencies with the package manager that ran it
3. creates two databases, `my_site` and `my_site_dev` (see below)
4. runs migrations on both and adds a welcome post to both
5. makes the first git commit

If a step fails, the closing message lists what failed instead of saying the project is ready. `valence init --help` lists the flags that skip steps (`--yes`, `--no-install`, `--no-db`, `--no-migrate`, `--no-seed`, `--no-git`) and `--learn`, which adds an interactive tutorial at `/_learn` while `valence dev` runs.

The frontend options: "None" gives plain HTML pages in `src/pages/`. "Astro" only adds the `astro` dependency; connecting it to the API is up to you. "Bring your own" adds nothing.

## Create your admin user

Init does not create a user, so the admin panel has no one to sign in until you run:

```bash
npm run user:create
```

It asks for an email, a password (not shown as you type) and a name, and gives the user the `admin` role. In scripts, pipe the three answers in, one per line:

```bash
printf '%s\n' "$ADMIN_EMAIL" "$ADMIN_PASSWORD" "Site Admin" | npx valence user:create
```

Like `migrate`, it writes to the dev database unless `NODE_ENV=production`, so create the production admin with `NODE_ENV=production npx valence user:create`.

## Two databases: dev and production

| Command | Database it uses |
|---|---|
| `valence dev` | `DB_NAME_DEV` if set, otherwise `<DB_NAME>_dev` (created if missing) |
| `valence migrate`, `valence migrate:generate`, `valence user:create`, `valence telemetry:aggregate` | the dev database, or `DB_NAME` when `NODE_ENV=production` |
| `valence start` | `DB_NAME` (`start` sets `NODE_ENV=production` if it is unset) |

`valence migrate` prints the database it is about to migrate.

The CLI reads the connection from `.env` (`DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, optional `DB_NAME_DEV`, `DB_SSLMODE`, `DB_SSLROOTCERT`, `DB_SSLROOTCERT_FILE`). The `db` block in `valence.config.ts` is validated, but the CLI does not read it, so change `.env`, not the config. Real environment variables win over `.env`.

## Day to day

```bash
npm run dev        # dev server with config watching and codegen
npm run migrate    # apply new files in migrations/ to the dev database
npm run build      # type-check the project with tsc
npx valence migrate:generate add-tags   # write the migration for config changes
```

- **Schema changes**: after adding a collection or a field to `valence.config.ts`, run `npx valence migrate:generate <name>`. It compares the config with the dev database and writes `migrations/NNN-<name>.sql`: new tables, new columns with their indexes and foreign keys, and (with localization) localized columns turned into JSONB. Review the file, then `npm run migrate`. It never drops or retypes a column on its own; it prints a note instead. It refuses to run while a file in `migrations/` is not applied yet, and writes nothing when the database already matches. Two things it does not do: it cannot tell a renamed field from a new one, so a rename adds an empty column under the new name and keeps the old column and its data with a note (copy the values across in the file, `UPDATE "posts" SET "new" = "old";`, before you apply it; a renamed `required` field fails on a table with rows); and its files are made to be applied once, by `npm run migrate`, which records each file and runs it in a transaction. Running a file again by hand is not safe: a localize step run twice wraps each value again (`{ "en": { "en": "Hello" } }`).

- **Content**: `/admin`. Collections come from `valence.config.ts`; each one gets admin pages, `/api/<slug>` REST routes, and generated types in `src/`.
- **Pages**: `src/pages/<name>/ui/index.html` is served at `/<name>`, `src/pages/home/ui/index.html` at `/`, and `detail.html` at `/<name>/<id>`. Files in `public/` are served as they are.
- **Scripts on pages**: every response carries a Content-Security-Policy with `script-src 'self'`, so inline `<script>` blocks do not run. Put scripts in `public/js/` and load them with `<script type="module" src="/js/...">`, the way the scaffolded pages do.
- **Who can read what**: by default every `/api/<slug>` route needs a signed-in user. The scaffolded `posts` collection has `access.read` returning only published posts, which is what lets visitors see them. Copy that pattern for other public collections.
- **List responses** are a page envelope: `{ docs, totalDocs, page, totalPages, limit, hasNextPage, hasPrevPage }`. System columns are snake_case (`created_at`, `updated_at`); your fields keep their config names.

## Localization

Add a `localization` block to `valence.config.ts` and mark fields `localized: true`:

```ts
localization: {
  defaultLocale: 'en',
  locales: [{ code: 'en', label: 'English' }, { code: 'es', label: 'Español' }]
},
```

Then run `npx valence migrate:generate localize` and `npm run migrate`. Each localized field becomes a JSONB column holding one value per locale (`{ "en": "Hello", "es": "Hola" }`); an existing text value is kept as the default locale's. The admin gets a locale selector and per-locale edit tabs, and the REST API reads and writes one locale with `?locale=es` on lists, single documents, `POST` and `PATCH`; a write without `?locale=` goes to the default locale and leaves the others alone. GraphQL queries and mutations take a `locale` argument the same way. Reads fall back to the default locale where a translation is missing; set `fallback: false` in the `localization` block to read `null` there instead (the admin list still shows the default locale's value so you can find untranslated rows). Locale codes are language tags such as `en` or `pt-BR`. A localized `select` keeps its option check: every locale's value must be one of the options or empty; converting an existing select column replaces every check on that column alone with that one, including a check you added by hand (`migrate:generate` prints a note saying so). If you changed a select's options before localizing it, rows that still hold a removed option make the migration fail on a check violation; it rolls back with no data lost, so fix those rows and run it again.

## Production

1. Point `.env` (or real environment variables) at the production database and set a long random `CMS_SECRET`. Init already wrote one; `valence start` refuses to run without it.
2. `NODE_ENV=production npx valence migrate`
3. `NODE_ENV=production npx valence user:create` for the first admin
4. `npm start`, behind a reverse proxy that terminates TLS (the server itself speaks plain HTTP).

`valence start` runs pending migrations on start, bundles `src/app/client.ts` if it exists, and listens on `PORT`.

## Known gaps

- `admin.pathPrefix` and `server.host` in `valence.config.ts` are accepted but ignored: the admin is always at `/admin` and the server listens on all interfaces (issue #396).
- `graphql: true` is accepted but ignored: `valence dev` and `valence start` mount no `/graphql` route. `@valencets/graphql` can build one, but its resolvers do not apply collection `access` rules, so do not expose it publicly as is.
- `telemetry.endpoint` is not mounted either, and no telemetry script is added to pages, so nothing collects analytics yet. `telemetry.enabled` and `telemetry.siteId` only feed the admin analytics view and `valence telemetry:aggregate`.
- The session cookie gets `Secure` only when Node itself received the request over TLS. `valence start` serves plain HTTP, so behind a TLS-terminating proxy the cookie goes out without `Secure`; it is still `HttpOnly` and `SameSite=Lax`.
- `valence build` only type-checks; there is no separate build output to deploy. Deploy the project folder and run `valence start`.
- Scheduling `valence telemetry:aggregate` (for example daily with cron) is up to you; the analytics dashboard reads its summaries.
