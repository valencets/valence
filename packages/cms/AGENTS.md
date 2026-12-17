# @valencets/cms — Agent Guide

The schema engine: one `collection()` definition produces DDL, Zod validators, REST + Local API,
admin UI, auth, and media handling. Largest package in the repo. Repo-wide rules: root `AGENTS.md`.

## Module map

```
src/
├── schema/        # collection(), global(), field.* factories, 22 field types (field-types.ts),
│                  # registry (slug uniqueness, lookup), infer.ts (schema → TS types)
├── validation/    # zod-generator.ts (FieldConfig → Zod, safeParse only), validators (slug/email)
├── db/            # query-builder.ts (chainable, field-allow-listed), safe-query.ts (THE SQL boundary),
│                  # sql-sanitize.ts (identifier allow-listing), column-map.ts (field type → PG column),
│                  # migration-generator.ts (schema diff → SQL), revision-queries, search-migration (tsvector)
├── access/        # per-collection/per-field create/read/update access fns + resolver
├── hooks/         # 11 collection lifecycle hooks + per-field hooks, ordered runners
├── auth/          # password.ts (Argon2id), session.ts (cms_sessions, expiry + soft delete),
│                  # cookie.ts, middleware.ts, rate-limit.ts, token-utils.ts (SHA-256 + timingSafeEqual),
│                  # auth-config.ts (auth:true injects email/password fields), auth-routes.ts
├── api/           # local-api.ts (programmatic CRUD, shares validation/hooks/access),
│                  # rest-api.ts (/api/:slug CRUD + bulk), read-body.ts (size-limited), openapi.ts
│                  # publish-at.ts (who may set publish_at and how: REST + admin share it)
├── admin/         # server-rendered admin: layout.ts (shell), list/edit/login/revision/analytics views,
│                  # field-renderers.ts (FieldConfig → HTML input), form-body.ts (form post → field values),
│                  # escape.ts (escapeHtml — use it ALWAYS),
│                  # editor/ (Tiptap bundle — the ONLY third-party browser JS, admin-only)
├── media/         # upload-handler (auth required), serve-handler (public), image-processor (Sharp),
│                  # storage-adapter (pluggable, see plugin-cloud-storage)
├── config/        # buildCms(config) → Result<CmsInstance, CmsError>; plugin.ts (plugins = CmsConfig transformers)
├── scheduler.ts / telemetry-scheduler.ts   # publish_at + daily aggregation timers
└── index.ts
```

`buildCms` returns `{ api, collections, globals, restRoutes, adminRoutes, pluginHooks }` — route Maps of
`path → { GET/POST/PATCH/DELETE }` consumed by the server in `@valencets/valence`.

## Hard rules

- **SQL:** never call `pool.sql` directly — go through `safeQuery` (parameterized, ResultAsync-mapped).
  Any identifier interpolated into SQL must pass `isValidIdentifier` / `isAllowedField`. Values are
  always `$n` parameters. The query builder does this for you; raw `safeQuery` is for auth/session paths.
- **HTML:** every interpolated string in admin views goes through `escapeHtml()`. No exceptions.
- **Bodies:** use `readStringBody`/`readRawBody` from `api/read-body.ts` (size-capped, Result-returning,
  settles on end, cap, error, abort and close). Over the cap (declared or streamed) the error code is
  `PAYLOAD_TOO_LARGE`; answer it with `bodyErrorStatus(error)` (413, else 400). REST and login use
  `sendBodyErrorJson` from `api/http-utils.ts`. Never `throw`/reject out of a body read.
- **Auth:** media upload requires a validated `cms_session`; media serve is deliberately public.
  Session cookies: `httpOnly; SameSite=Lax; Secure` (Secure follows transport). CSRF token on all admin forms, bound to the session (`admin/csrf-store.ts`).
- **Dates in the admin:** a date field is a TIMESTAMPTZ that comes back as a `Date`. Never print it with
  `String()`, `toString` or `toLocaleString` (server zone): use `admin/format-date.ts` (`formatDateValue`,
  `formatTimestamp`, `toDateInputValue`). The admin shows and reads every time in UTC, and so does the
  REST date schema (`utcDateText` in `validation/date-text.ts` adds `Z` to a zone-less time). REST
  filters (`utcDateFilters`, `findBadDateFilter`) and the admin list's filters (`admin/list-filters.ts`)
  use the same rewrite, so a filter finds a row with the text it was written with. Array and blocks
  rows post the datetime-local value zone-less inside their JSON; the decoded form keeps it as sent
  and validation adds the `Z`, so every admin write must store the validated data. The input keeps
  milliseconds (`step="0.001"`; Chromium posts `.250` as `.25`). The e2e server
  runs in America/Chicago (`tests/e2e/global-setup.ts`) so a zone slip shows up there.
- **Revisions:** `db/revision-queries.ts` sends the snapshot as `$4::text::jsonb` (a JS string bound
  to JSONB is encoded twice) and reads rows saved as one JSON string. `renderRevisionDiff` takes the
  collection's fields to print dates in UTC.
- Admin views are plain HTML strings — no template engine, no client framework. Interactivity comes from
  `@valencets/ui` components and `@valencets/reactive` signals.
- The admin CSP allows scripts by nonce only, so inline `on*` attributes never run. Render a class or
  `data-*` hook and add the listener in `admin/editor/` (wired from `admin-client.ts`):
  `list-controls-client.ts` (filter selects, locale selector, select all), `array-field-client.ts`
  (array rows), `blocks-client.ts`, `media-upload-client.ts`. `list-controls-client.test.ts` fails on an inline handler in the list view.

- **Defaults and field access:** `applyFieldDefaults` (`schema/field-defaults.ts`) fills a create before
  hooks; the Local API write filter then swaps a value whose `access.create` refuses the caller for the
  field's default, so a field a create may not set starts on its default, not `NULL`.
- **Validation on every path:** `validation/validate-document.ts` (`validateDocument`,
  `validationMessage`) runs the REST schemas inside the Local API: create checks the document (a
  draft only the fields sent), update the fields sent, after `beforeValidate`. Refusals are
  `INVALID_INPUT` "Validation failed: path: message; ...", the text REST and the admin show. REST and
  the admin validate first (the admin with condition-aware schemas) and pass `skipValidation: true`;
  anything else that writes (GraphQL, media upload, plugins, user code) is checked. Keys that are not
  fields pass through. A json field takes text or the value itself; a date a string or a `Date`.
- **Localized writes:** a localized column is JSONB keyed by locale. In `api/local-api.ts` a create
  or update always writes one locale: `args.locale`, else `defaultLocale` (`wrapLocalizedFields` on
  create, `mergeLocalizedUpdate` on update, which also checks names with `getValidFieldNames`). Never
  store a bare value: every localized read is `col->>'<locale>'` (`col->'<locale>'` for JSONB-typed
  fields: group, array, json, multiselect, blocks), so it reads `null` everywhere. With no locale, a
  value keyed only by configured codes (`options.locales`) is kept whole or merged. The merge sends
  the value as JSON text cast `::text::jsonb`; binding it as `::text` stored objects as
  "[object Object]" (tests/integration/localized-value-types). With no `defaultLocale` (no
  localization) every method drops `args.locale` (`usedLocale`): such columns are plain.
- A stored select or multiselect value that is no longer an option is rendered selected as
  "(not an option)" (`admin/field-renderers.ts`), so saving the form unchanged is refused with the field's name.

## Adding a field type (7 steps, TDD each)

Admin forms post `application/x-www-form-urlencoded`. `decodeAdminForm` keeps one string per key
except for multiselect (every value, after an empty marker), array and blocks (the JSON their hidden
input carries) and group (rebuilt from `group[child]` inputs). Nested inputs (group children, block
children, array rows `items[i][child]`) never use a bare child name, or they would post as a
collection field. Array rows are rendered from the stored JSON, with a blank row in a `<template>`.

1. `schema/field-types.ts` — add to `FieldType` const + discriminated union
2. `schema/fields.ts` — factory function
3. `db/column-map.ts` — PG column mapping
4. `validation/zod-generator.ts` — Zod schema builder
5. `admin/field-renderers.ts` — HTML renderer. If the value is not a single string (JSONB: arrays,
   objects), also teach `admin/form-body.ts` how the form posts it, and add the type to
   `tests/integration/admin-form-fields.integration.test.ts`, which saves the rendered form back
6. `schema/infer.ts` — TS type mapping
7. Check codegen output in `@valencets/valence` (`codegen/type-generator.ts`) still maps the type

## Tests

Mock pools from `src/__tests__/test-helpers.ts` (`makeMockPool`, `makeErrorPool`); no real DB in unit
tests. Real-Postgres coverage lives in root `tests/integration/`.
