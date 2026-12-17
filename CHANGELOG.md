# Changelog

Changes that matter to people who use the Valence packages. Packages are versioned and
published separately; each entry names the package it belongs to.

## Unreleased

Everything on top of `master` at 8ecf533 (cms 0.13.0, core 0.6.0, db 0.3.0, graphql 0.1.1,
reactive 0.3.0, telemetry 0.3.1, ui 0.4.0, valence 0.18.0). All packages are 0.x, so each
breaking change below calls for a minor bump of its package.

### Breaking changes and how to upgrade

**@valencets/graphql: generated type names carry the collection prefix.** Select enums, group
types, array item types and block types used to be named after the field alone, so two
collections with a `status` select collided on one `status_enum`. They are now prefixed with the
owning collection type (the singular, capitalized slug) and the parent field path: on a `posts`
collection, `status_enum` becomes `Post_status_enum` and `seo_group` becomes `Post_seo_group`; on
`orders`, `items_item` becomes `Order_items_item`; on `pages`, a block type becomes
`Page_content_hero_block`. Update queries, fragments and generated client types that name these
types. Collection types themselves (`Post`, `PostInput`) keep their names.

**@valencets/graphql: list queries are paged like REST.** A list query without `limit` used to
return every row; it now returns 25. `limit` is clamped to 1..100 and `page` to 1 or more. Page
through larger sets with `page`.

**@valencets/graphql: drafts stay out of GraphQL.** By-ID and list queries return published
documents only on collections with `versions: { drafts: true }`; there is no draft option yet.
Use the REST API with a CMS session to read drafts (below).

**@valencets/cms: drafts over REST need a session.** On a collection with
`versions: { drafts: true }`, `GET /api/:collection?draft=true` used to include drafts for any
caller that passed the collection's `read` access, including anonymous callers when `read` was
public. `?draft=true` now takes effect only with a valid CMS session; without one the list stays
published-only. `GET /api/:collection/:id` was published-only and had no way to return a draft;
it now accepts `?draft=true` under the same rule. In the Local API, `findByID` returns published
documents only unless you pass `includeDrafts: true` (the admin does this for its edit page).
`update`, `publish` and `delete` by ID now reach drafts, which fixes saving and
publishing a draft from the admin (#376).

**@valencets/cms: new error code `CmsErrorCode.PAYLOAD_TOO_LARGE`.** Code that maps every
`CmsErrorCode` (an exhaustive lookup table or `Record<CmsErrorCode, ...>`) must add it.

**@valencets/cms: request bodies are capped.** REST create, update and bulk bodies, login and
every admin form post are read up to 1 MB; media uploads up to 10 MB. A larger body, or a
`Content-Length` over the cap, gets 413 with `Connection: close`. The body reader also settles
(400) when the client goes away before or during the read, where it used to wait forever.

**@valencets/cms: upload collections get their media columns, and an upload creates a
document.** `upload: true` now adds `filename`, `mimeType`, `filesize`, `storedPath` and
`altText` to the collection (in `buildCms` and in `generateCreateTableSql`), as the guide always
said; a field you declare under one of those names is kept as declared. `POST /media/upload` now
inserts a document in the upload collection and answers `201` with `id` and `collection` next to
the file metadata, and applies the collection's `mimeTypes`, `maxFileSize`, `focalPoint` and
`imageSizes`. With more than one upload collection, name one with `?collection=<slug>` (400
without it). Upgrade: add the five columns to existing upload tables, for example
`ALTER TABLE "media" ADD COLUMN "filename" TEXT, ADD COLUMN "mimeType" TEXT, ADD COLUMN "filesize"
INTEGER, ADD COLUMN "storedPath" TEXT, ADD COLUMN "altText" TEXT;` (add `NOT NULL` to the first
four once old rows are filled in).

**@valencets/valence: `readRequestBody` is capped at 1 MB.** It takes an optional `maxBytes`
(default `DEFAULT_ACTION_MAX_BODY_BYTES`, 1 MB) and rejects a larger body or a dropped
connection. `readActionBody` returns the same as a `Result` instead of rejecting. Action form
posts follow `server.maxBodyBytes` (default 1 MB) and get 413 above it.

**@valencets/valence: new required members on context and config types.** `LoaderContext`,
`ActionContext` and `OnServerContext` gained `readStoreState`, and
`ResolvedValenceConfig['server']` gained `maxBodyBytes`, and `ResolvedValenceConfig` gained
`scheduledPublish`. Apps that only receive these objects need no change. Code that builds them by
hand (test doubles, custom servers) must add the members, for example
`readStoreState: async () => null`, `maxBodyBytes: 1_048_576` and
`scheduledPublish: { enabled: true, intervalMs: 60_000 }`.

**@valencets/valence: `valence start` defaults to `NODE_ENV=production`.** It used to run with
whatever `NODE_ENV` was set, and with none set it read `DB_NAME_DEV` (or `<DB_NAME>_dev`). It now
sets `NODE_ENV=production` when it is unset, so it uses `DB_NAME`. Run
`NODE_ENV=production valence migrate` before the first `valence start`, or set `NODE_ENV`
yourself to keep the old database.

**@valencets/db: refused connections report `CONNECTION_FAILED`.** Network errors such as
`ECONNREFUSED` map to `DbErrorCode.CONNECTION_FAILED` with a readable message. Code that matched
the previous code for these errors must match `CONNECTION_FAILED`.

**@valencets/telemetry: beacon bodies are capped at 64 KB.** A body over `maxBodyBytes`
(default `DEFAULT_BEACON_MAX_BYTES`, 64 KB) gets 413; it is the one answer that is not 200.

**@valencets/cms: collection `beforeChange` and `afterChange` hooks and field `beforeValidate`
hooks run.** They were accepted and never called. A create or update now runs, in order: the
fields' `beforeValidate`, the collection's `beforeValidate`, the collection's `beforeChange`, the
fields' `beforeChange`, the write (with `beforePublish`/`afterPublish` right around it when
publishing), the fields' `afterChange`, then the collection's `afterChange`. Configs that
registered these hooks will see them run for the first time. The change hooks run inside the
write's transaction: an error in one fails the write and rolls it back, and a slow hook (a
webhook call) holds the transaction open, so send notifications without awaiting them. What the
last `afterChange` returns is what `create`/`update` and the REST API return; return `undefined`
to pass the row through. Publishing now also runs the fields' `afterChange`, which it skipped.

**@valencets/cms: hook data can hold objects and arrays.** `HookData` values are now `HookValue`:
a column value, or the JSON of a group, array, blocks or json field, which is what hooks were
already handed at runtime. TypeScript code that passed `args.data.<name>` where a string or
number is expected may need a `typeof` check. `beforeChange` and `afterChange` hooks also get
`args.db` (`HookDb`: `findByID`, `find`, `update`) bound to the write's transaction; its
writes run no hooks.

**@valencets/cms: `beforeValidate` runs before validation, in REST and the admin too.** The
REST API and the admin validated the body first, so a `beforeValidate` hook could not fill a
required field (the README's `slug` made from the title was refused with 400). Every write path
now runs the fields' and then the collection's `beforeValidate` once, before validation, through
`runBeforeValidate` (exported for custom routes), and validates what the hooks return. These
hooks now see the body as the client sent it, before any coercion: admin form values arrive as
strings, as the form posts them. A hook that fails answers 400 with its message in REST, shows it
on the admin form, and answers 400 in autosave; nothing is written. A REST body that is not a JSON
object is refused before the hooks run. On an auth collection the strict schema now also checks
the hooks' output, so a `beforeValidate` hook may not set `role` or the auth fields through REST;
set those in `beforeChange`. In REST and the admin, `publish_at` is taken out of the body and
checked on its own before the hooks run, so these hooks do not see it and cannot set it. Code
that calls the Local API after running the hooks itself passes `skipBeforeValidate: true` to
`create`/`update`.

**@valencets/plugin-seo: the auto-title fills the seo group.** The hook wrote a `seo.metaTitle`
key, which no collection accepts; with collection hooks running, that would have failed every
create. It now sets `seo.metaTitle` from `titleField` (plus `metaTitleSuffix`, cut to the field's
60 characters) when it is empty, keeps the rest of a sent group, and leaves an update that sends
no `seo` group alone, so renaming a post does not change or wipe its stored SEO fields.

**@valencets/plugin-nested-docs: breadcrumbs are stored.** The hook returned `[self]` as a JSON
string and nothing was saved. After each write the `breadcrumbs` JSONB column holds the whole
trail, root first and the page last (`[{ id, label }]`); when a page's trail changes (renamed or
moved), the trails of every page below it are rewritten in the same transaction. A move that
makes a page its own ancestor fails (REST answers 400 with the reason) and changes nothing; tree
writes to a collection take turns (the plugin's `beforeChange` hook takes `args.db.lock`, ahead
of the collection's own `beforeChange` hooks), so two opposite moves at once cannot both pass, and
a hook of yours that writes through `args.db` cannot deadlock with a tree write. A chain deeper than 100 levels, or a move or rename that would
rewrite more than 10,000 pages below it, is refused with a message saying so. A move that would
put any page below it past 100 levels is refused too (REST 400, "moving it would put <id> deeper
than 100 levels"); it used to succeed, and that page's next save then failed. Renames, which
deepen nothing, still go through in a tree that is already too deep; each page below is judged
from its own stored trail, so a Local API caller cannot pass a move off as a rename by sending a
long `breadcrumbs` value. A stored trail counts only when it ends with the same ids, from the
saved page down, as the new trail; one saved by a caller before the plugin owned the trail
counts as none, so it cannot let a move put that page past the limit. The trail is the plugin's to write: a `breadcrumbs` value sent with a
create or update is dropped before the write (a move sent with the page's new trail used to
store it and leave the trails below unchanged). Rows saved before
this version keep their old breadcrumbs until they or an ancestor are saved again. A localized
label is read in the config's default locale, or, without text there, the first text stored
(JSONB orders locale codes by length, then alphabetically).

**@valencets/cms: whole-number and date fields are checked on write, and some dates that used
to be stored are refused.** A `number` field without `hasDecimals` (an `INTEGER` column) now
refuses a fraction, or a value outside -2147483648 to 2147483647, with 400. A `date` field now
takes only ISO 8601 on a real calendar day: `2027-01-31`, optionally with a time and a zone such
as `Z`, `+05`, `+05:30` or `-0800`. Before, a plain date field passed the text to JavaScript's date
parser, so other forms such as `2027/01/31`, `Jan 31 2027` and `1/31/2027` were stored, and an
impossible day such as `2024-02-30` was stored as the next real one (2024-03-01); these now get
400. A localized field stored any of these values as text in its JSONB. The admin date input
posts `YYYY-MM-DD` and is not affected. Send ISO dates from other clients, and `hasDecimals: true`
for fractions.

**@valencets/cms: REST checks `publish_at` instead of dropping it, and a manual publish clears
it.** `POST` and `PATCH` used to strip `publish_at` from the body without a word. A body that
carries it is now checked (see Fixes and additions) and answered with 400 when the request cannot
schedule: on a collection without drafts, with a time that is not in the future or has no time
zone, with a publish, or on a `PATCH` without `?draft=true`. Leave `publish_at` out of bodies that
are not meant to schedule. Publishing or unpublishing by hand (REST, admin, bulk, Local API) now
sets `publish_at` to null, so a stale schedule can no longer publish a document again after it was
unpublished.

**@valencets/cms: blank values clear optional fields and fail required ones.** The admin form
posts `''` for an empty input, and the generated Zod schemas used to read it loosely: an emptied
optional number was saved as `0`, an emptied optional date, relation, media, email, URL, color or
JSON field was dropped from the update so the old value stayed, and a required text, textarea or
richtext field accepted `''` or spaces. Now, on optional number, date, select, relation, media,
email, URL, color and JSON fields, `''`, spaces and `null` all validate to `null`, so an update
clears the column; REST bodies get the same reading, and `null` is accepted where it used to be a
400 (a number used to read `null` as `0`). A required text, textarea, richtext, number or date
that is blank or only spaces is a 400 with `<field>: Required`, also on drafts and partial
updates; for a required richtext, markup with no text and no image, video, iframe or rule (the
`<p></p>` an emptied editor posts) is blank too. Text is stored as sent, spaces included.
Autosave, which used to write the raw form when validation failed, now saves the fields that
validate (an emptied optional number or date as `null`), leaves the others as stored, and lists
them in its reply (`unsaved: ["title: Required"]`); the status reads "Saved at 3:04; not saved:
title: Required". Before, a cleared required title with an empty optional number or date made
every autosave fail with a 500. An explicit `0` is still `0`, an optional text
emptied to `''` is still stored as `''`, and an empty password still keeps the current one. In
the admin, an optional select now has a "None" choice, chosen when nothing is stored; before, the
browser picked the first option and saving the form stored it. A stored select value that is no
longer among the options stays selected as "(not an option)", so saving the form unchanged is
refused with the field's name instead of quietly storing None or the first option; a
multiselect does the same for each stored value no longer among its options (saving dropped it).
An optional boolean takes `null` as no value too (REST answered 400 "expected boolean, received
null"). OpenAPI marks the optional fields above (number and boolean included) `nullable`, and an
optional select's `enum` lists `null`, as OpenAPI 3.0.3 needs for a strict validator to take it. To keep a value when a client
leaves a field empty, leave the key out of the body.

**@valencets/cms: a field's `defaultValue` is now applied on create.** It was declared and
documented but read by nothing: a create that left the field out stored `NULL` (or failed the
`NOT NULL` of a required column), and the admin new form started empty. Now a create through the
Local API, REST, GraphQL or the admin fills each field it leaves out (key absent or `undefined`)
with its default, before `beforeValidate` hooks and validation, so a required field with a
default may be left out. A field whose `access.create` refuses the caller gets its default, not
the value sent. A value you send wins, `null` and `''` included: they keep the blank
meaning above (no value on an optional field, `<field>: Required` on a required one). Updates
never fill defaults. The admin new form starts each input on its default. In GraphQL a required
field with a default is no longer non-null in the input type, and in OpenAPI it is no longer in
the input schema's `required` list and carries `default`. Fields inside row, tabs and collapsible
are filled; children of group, array and blocks, and password fields, are not. A create that used
to leave such a field `NULL` now stores the default (for example `valence init`'s `users.role`
becomes `editor`); pass `null` to keep the old result.

**@valencets/cms: a date and time with no zone is read as UTC by REST and the admin.** A `date`
field sent as `2027-01-31T10:00` (or with a space for the `T`) used to be stored in the Node
process's zone, 16:00 UTC on a server in Chicago; it is now stored as 10:00 UTC, as the admin's
datetime inputs and `publish_at` already read it. REST filters (`?starts=2027-01-31T10:00`) and the
admin list's `filter_<name>` read it the same way, on date fields and on `created_at`,
`updated_at`, `deleted_at` and `publish_at`, so a client that writes and filters with one string
finds its row; they used to read it in the server's zone. A client that meant the server's local
time must send the offset. Local API and GraphQL writes read it as UTC too (below); a Local API
`find` filter still passes it through (Known gaps).

**@valencets/cms: a write to a localized field that names no locale goes to the default
locale.** A Local API `create` or REST `POST` with no locale stored the bare value in the JSONB
column, where it read `null` in every locale; it is now stored as `{ "<defaultLocale>": value }`.
An `update` or `PATCH` with no locale replaced the whole column, dropping the other locales; it
now merges the value into the default locale and keeps the rest. A Local API value that names
its locales (`{ en: 'Hello', es: 'Hola' }`, every key a configured locale code) is stored as it
is on create and merged locale by locale on update, so an update can no longer remove a locale
by leaving it out of the object: send `{ es: null }` to clear one. `createLocalApi` takes the
locale codes as `options.locales` (default: just `defaultLocale`); `buildCms` passes them. Apps
without `localization` ignore a `locale` on every path (Local API, REST `?locale=`, GraphQL
`locale:`); it used to store "[object Object]" in a plain column or answer a Postgres error.
Read in a locale, a localized group, array, json, multiselect or blocks field now comes back as
its value instead of its JSON text.

**@valencets/cms: the Local API validates what it writes, as REST does.** `api.create` checks the
document and `api.update` checks the fields it is given against the schemas REST uses, after the
`beforeValidate` hooks; a draft create on a versioned collection checks only the fields sent. A
refusal is `INVALID_INPUT` with REST's message (`Validation failed: title: Required; status: ...`)
and nothing is written. Input the Local API used to store and now refuses: `''` or spaces in a
required text, textarea or richtext field (and a required field left out of a create); a fraction
or text in a whole-number field, or a number outside INTEGER; a select or multiselect value that is
not an option; a relation or media id that is not a UUID; a date that is not an ISO 8601 date (it
failed in Postgres as `INTERNAL`); JSON text that does not parse in a json field; and an array,
blocks, group or multiselect value given as JSON text (`tags: JSON.stringify(['a'])`, which was
stored as one JSON string): pass the array or object itself. A value that names its locales
(`{ en: 'Hello', es: '' }`) is checked locale by locale. A blank optional value is now stored as
`null`, and a zone-less date and time as UTC, as REST stores them. Keys that are not fields
(`_status`, `publish_at`, upload columns) pass through. Code that has already validated, as the
REST API and the admin have, passes `skipValidation: true`. Everything that writes through the
Local API is covered: GraphQL mutations, the media upload, plugins and your own code.

**@valencets/graphql: `update<Type>` takes `<Type>UpdateInput`, and errors carry a code.** The
update mutation's `data` argument is a new input type with every field optional, so an update
sends only what it changes; it used the create input, which made every required field mandatory.
A query whose variables are typed `$data: PostInput!` for `updatePost` must say
`PostUpdateInput!`. Every error that comes from the Local API now has `extensions.code` set to
its code (`INVALID_INPUT`, `NOT_FOUND`, `INTERNAL`); a refused write answers
`Validation failed: ...` with `INVALID_INPUT`. A group, array or blocks field (a String in the
schema) is decoded from JSON text before it is written; it used to be stored as a JSON string
that read back as an error. Text that does not parse is refused as `Validation failed: <field>:
Invalid JSON`.

### Fixes and additions

- cms: an update of a localized array, group, json, number or boolean stores the value itself.
  The locale merge bound it as text: an object became the string "[object Object]" and a number
  or boolean a JSON string, so a REST `PATCH` with or without `?locale=` destroyed an array or
  group. Rows written that way still hold the text and need saving again.
- cms: the admin edit form shows a localized group or array in the chosen locale. Its inputs
  came up empty (the value was turned into "[object Object]") and saving answered 400.
- graphql: a `json` field answers its value as JSON text. A stored object or array answered
  `null` and "String cannot represent value". A mutation whose read-back in the locale fails
  answers the written document instead of an error for a write that landed.

- cms: `localization.fallback` (in `buildCms` or `valence.config.ts`) is read. It was accepted and ignored, so a read in a
  locale with no translation always got the default locale's value. Left out or `true`, that is
  still what happens. With `fallback: false`, the Local API (`find`, `findByID` with `locale`),
  REST `?locale=` and GraphQL list `locale:` read `null` for that field, and a filter or sort on
  it uses that locale's own value only. The admin keeps falling back so an untranslated row can
  still be found in its list. `createLocalApi` and `createQueryBuilder` take an optional
  `{ fallback }` after `defaultLocale`.
- cms: a localized number, boolean or date read with a locale keeps its type. `?locale=es&sort=rank`
  ordered 10, 2, 9 in REST and the admin list, numbers came back as strings, and
  `?locale=es&featured=true` on a localized boolean answered 500 (`text = boolean`). The
  value is now cast to the column's own type for select, filter and sort. A stored value the
  type refuses (1.5 in a whole-number field, `"next tuesday"` in a date, saved before writes
  were checked) reads as null in that locale and sorts and filters as null, instead of making
  every locale read of the collection answer 500; read without a locale to see the raw value.
- cms: `beforeChange` and `afterChange` hooks get `args.db.lock(collection)`, a lock held until
  the write's transaction ends. A write that asks for the same lock waits, then reads what the
  first committed. Take it before writing any row, and when a hook locks several collections, in
  the same order everywhere, or two writes can deadlock (Postgres fails one of them). It is a
  Postgres advisory lock; the Postgres pool is the only database `@valencets/cms` supports.

- cms: admin Save Draft on a post whose schedule has passed (with `scheduledPublish` off, or
  before the next check) no longer fails with "publish_at must be in the future". The form sends
  the stored time back on every save; that unchanged time is now kept as it is. Since that time
  has passed, with `scheduledPublish` on the saved edit goes live at the scheduler's next check;
  clear the time to keep it a draft. (Whether Save Draft should instead clear or refuse a passed
  schedule is still open.) REST is stricter: a `PATCH` that sends the stored past time back gets
  400; leave `publish_at` out of the body to keep it.
- cms: drafts can be scheduled over REST and in the admin. `POST /api/:collection?draft=true` and
  `PATCH /api/:collection/:id?draft=true` accept `publish_at` as an ISO 8601 time with a zone,
  which must be in the future (a past time would publish within a minute, almost always a time
  zone mistake); `null` cancels. Whoever passes the route's `create` or `update` access, the same
  check that lets them publish, may schedule. The admin edit form of a new or draft document has
  a "Publish at (UTC)" input: Save Draft stores the time, Publish with a time set is refused so a
  schedule never goes live early by a misclick, and the status badge shows the schedule.
- valence: `valence dev` and `valence start` publish drafts whose `publish_at` has passed. The cms
  publish scheduler existed but nothing started it, so the date was stored and ignored. It runs
  when a collection has `versions: { drafts: true }`, checks every 60 s, and stops on shutdown;
  `scheduledPublish: { enabled: false }` in `valence.config.ts` turns it off and `intervalMs` sets
  the interval (one second to one day). The scheduler publishes with one `UPDATE` per collection:
  it does not run the `beforePublish`/`afterPublish` hooks and writes no revision. On upgrade,
  drafts whose `publish_at` already passed while nothing ran go live within the first interval
  after the server starts; clear their `publish_at` first if they should stay drafts. Shutdown
  waits at most 2 s for the database pool, so it no longer hangs during a database outage.
- cms: the admin list and array controls work under the admin CSP (#388): the status filter
  queries `_status` and stays marked, filters on names that are not columns are ignored instead
  of emptying the list, `?view=grid` shows the grid on upload collections, select filters and the
  locale selector no longer use inline `onchange` (the nonce-only CSP blocked them), select all
  checks every row, and array fields show their rows and add, edit and remove them.
- cms: the admin works with localized collections. `buildCms` never passed `localization` to
  the admin, so a localized collection had no locale selector or tabs, its edit form showed the
  raw JSONB, and a save replaced every translation with the one string typed. The admin now
  reads `?locale=`, shows the selector and tabs, and saves, autosaves and creates in that locale;
  the dashboard and relation options show the default locale's text.
- cms: localized rows can be saved in Postgres. With localization on, the search trigger from
  `generateCreateTableSql(collection, true)` compared a JSONB column with `''`, which Postgres
  rejects, so every insert and update failed; it now indexes JSONB with `to_tsvector(jsonb)`.
  Tables created by the old generator keep the old trigger function: regenerate the
  `<slug>_search_update()` function (the `CREATE OR REPLACE FUNCTION` block of the new SQL) to fix
  them. `create` with a `locale` also stored the value as a JSON string instead of an object.
- cms: an `update` with a `locale` runs the same hooks as any update. It skipped
  them before, in the Local API and the REST API's `PATCH ?locale=`. Create and update hooks both
  see the plain value written in that locale; create used to hand them `{ "<locale>": value }`.
- cms: sorting or filtering a localized field with a locale works. The admin list sorted by a
  localized column came back empty and REST `?locale=es&sort=title` answered 500 (`ORDER BY
  "title"` was ambiguous); a filter such as `?locale=es&title=Hola` matched nothing. Both now
  use the value in the requested locale, falling back to the default locale.
- cms: localized fields inside `row`, `tabs` and `collapsible` layouts are localized everywhere.
  A create or update with a locale replaced their whole JSONB value with a plain string, losing
  the other locales, and the admin showed no locale tabs or selector for them.
- cms: autosave no longer uses up the edit form's CSRF token. On collections with drafts, once
  an autosave had run, the next autosave and the editor's Save Draft or Publish answered 403
  "invalid CSRF token". Autosave now checks the token without using it; the form submit still
  does.
- cms: admin CSRF tokens belong to the session that loaded the page. Before, any live token
  authorized any admin POST in any session, and the login page handed tokens to anyone, so a
  token from `GET /admin/login` could delete a post. Login-page tokens now work only on the login
  form, a token from another session is refused, and both pools are capped (1,000 login tokens;
  100 per session, 1,000 sessions). An admin page left open across a logout and a new sign-in
  must be reloaded before it can save.
- cms: uploading from a media field in the admin works (#390): the client sends the raw file
  with `X-Filename`, the field keeps the new document's id, and a required media field that
  already has a value no longer asks for the file again.
- cms: the admin saves array, blocks, multiselect and group fields (#389); block inputs no
  longer overwrite collection fields; bulk actions read every checked id; the unpublish route is
  registered; the query builder accepts fields nested in layout fields.
- cms: logout (`POST /api/users/logout`, `POST /admin/logout`) answers 500 and keeps the
  session cookie when the session row cannot be ended, so the client can retry; it used to say
  "Logged out" while the session id stayed valid. API login answers 500 when it cannot end the
  user's older sessions, instead of issuing a new one beside them.
- cms: saving a document in the admin waits for its revision; when the revision cannot be
  written the document is still saved and the toast says the history has a gap.
- cms: `startPublishScheduler` logs the collection and the database error when a scheduled
  publish fails; it used to drop the error and leave the document a draft with no trace. A
  lasting failure is logged once, again only when the error changes, and a line says when the
  collection works again; the line names the retry delay the timer really uses.
- cms: autosave no longer writes into a published document. A draft and its published
  document share one row, so every autosave of a published post went straight to the public
  site. The edit view shows autosave on drafts only, and the autosave route answers `409`
  without writing when the stored document is published. When a save is refused, the
  `<val-autosave>` indicator shows the server's reason after "Save failed" (for the `409`, that
  autosave is off for published documents), so when a draft is published from another tab or by
  the scheduler while it is open, the editor's next autosave says so. Nothing polls: an editor who
  stops typing is not told.
- cms: an edit the admin rejects (invalid CSRF token, failed validation, a failed save)
  re-renders with the document's stored status, so a published document keeps its Published
  badge and Unpublish button instead of showing as a Draft.
- cms: when the admin's scripts fail to load (`admin-client.js`, its shared chunk or the
  lazy `@valencets/ui` chunk) or the components fail to register, the console says why and the
  page shows a message; the hidden admin controls used to stay blank with no word. An error
  thrown while `admin-client.js` runs, after it loaded, is not covered.
- core: a link click whose client-side navigation fails (error status, a response without the
  fragment header, no container to swap into) loads the page in full instead of doing nothing;
  a failed back/forward navigation reloads the page. A navigation aborted by a newer one does
  neither.
- core: `readBody` and the body-limit middleware settle and close the connection the same way.
- reactive: signal cycles stop after a bounded number of passes; computeds are marked dirty
  before any effect runs.
- telemetry: stream errors settle the read.
- ui: `validateTheme` and the theme token lists are exported from the package entry.
- valence: `readStoreState` reads store state from loaders, actions and `onServer` routes;
  `server.maxBodyBytes` sets the action form post cap; `valence init` creates databases over SQL,
  seeds every database it migrates, mints `CMS_SECRET` with `crypto.randomBytes` and builds
  cleanly; `--help` works per command; `user:create` takes piped answers and hides the password;
  `valence migrate` names the database it targets, runs its column naming check while the pool
  is still open (it ran on a closed pool and never warned), closes the pool when there is
  nothing to migrate, and reports telemetry migrations that fail to load or run (still not
  fatal; they used to fail silently).
- valence: `localization` in `valence.config.ts`. It was dropped without a word, so a valence app
  could not turn on the localized admin and API. `defineConfig` now validates it (at least one
  locale, `defaultLocale` among them, language-tag codes) and `valence dev` and `valence start`
  pass it to `buildCms`.
- valence: `valence migrate:generate [name]` writes `migrations/NNN-<name>.sql` from the
  difference between `valence.config.ts` and the database: new tables (referenced ones first),
  new columns with their indexes and foreign keys, and with localization, localized columns
  turned into JSONB with the existing text kept under the default locale. Until now every
  migration after `001-init.sql` had to be written by hand, so a new collection had no table.
  It never drops a column, refuses while a migration file is unapplied, and writes nothing when
  the database matches.
  A localized `select` gets an option check on its JSONB value (each locale's value one of the
  options or null); before, its text check made the generated SQL fail on CREATE and on the
  JSONB conversion. Converting an existing select drops every check on that column alone (a
  hand-added one too; `migrate:generate` prints a note, since `valence migrate` shows no NOTICEs)
  and adds back only the option check. If the options changed since the column was created, a
  row holding a dropped option makes that migration fail on a check violation and roll back;
  fix those rows first. A rename is not detected: it adds an empty column and keeps the old one.
  Apply generated files once, with `valence migrate`; rerunning one by hand is not safe.
- valence: `valence init`'s `001-init.sql` creates the `search_vector` column, index and trigger
  for `posts` and `users`, so `?search=` works on a new project. Existing projects: run
  `valence migrate:generate add-search` and `valence migrate` to add them.
- cms: `generateSchemaSyncSql` is the planner behind `migrate:generate`. Hidden fields (an auth
  collection's `password_hash`) are no longer put in the search index by the migration generator.
- cms: `GET /api/<slug>/:id?locale=es` reads that locale, as the list route does; it returned the
  raw JSONB object and took any locale code. `findByID` takes `locale`.
- cms: the admin prints stored dates in UTC instead of the server's zone. The list and the
  dashboard printed a date field with `Date#toString`, so on a server west of UTC a date saved as
  2026-12-01 showed as `Mon Nov 30 2026 18:00:00 GMT-0600`; the dashboard's Created column did
  the same, and revision history used `toLocaleString` (server zone and locale). A date with no
  time of day now shows as `2026-12-01`; one with a time, `created_at` and revision times show as
  `2026-12-01 03:30 UTC` (seconds when set). In the edit form, a date that has a time of day gets
  a `datetime-local` input labelled UTC instead of a date input; before, the date input showed
  only the day and saving the form unchanged cut the time to midnight. The admin form reads a
  zone-less date and time posted for a date field (`2026-12-01T03:30`) as UTC, as it already
  does for publish at; before, it was read in the server's zone. A stored time with milliseconds
  keeps them through an unchanged save (it was cut to whole seconds). Dates inside array and
  blocks rows get the same input; the row editors post its zone-less value, and the date schema
  stores it with `Z`, so a row edit no longer turns `10:30 UTC` into a time with no zone.
- cms: admin revision history works. Each revision was saved as one JSON string in the JSONB
  `data` column (the document was stringified and then encoded again by the driver), so the
  revision diff page listed the characters of that string as fields (`0`, `1`, `2` ...). A
  revision is now stored as the document object, rows saved the old way are read back as the
  document they hold (no migration needed), and the diff prints a date field the way the list
  does (`2026-12-01 03:30 UTC`) and arrays, groups and JSON as JSON.

- graphql: the `locale` argument is checked and the single-document query has one. The list
  query read an unknown locale (`locale: "xx"`) as the default locale, or as `null` with
  `fallback: false`, where REST answers 400; it now answers a GraphQL error
  `Invalid locale: xx` (code `BAD_USER_INPUT`) and reads nothing. An empty locale is refused the
  same way. The single-document query had no `locale` argument; it now takes one and falls back
  like REST's `GET /api/:collection/:id?locale=`. A query with no locale on a localized collection
  returned `null` for every localized field with `String cannot represent value: { en: ... }`; it
  now reads the default locale. `createGraphQLRoutes` takes the locales from the new
  `CmsInstance.localization`; `generateGraphQLSchema(collections, api, { localization })` and
  `buildCollectionResolvers(api, collections, { localization })` take them as an optional
  argument, and without it the locale passes through unchecked as before.
- graphql: `create<Type>` and `update<Type>` take a `locale` argument, checked like the queries'
  (`Invalid locale: xx`, `BAD_USER_INPUT`, nothing written); without one they write the default
  locale. They answer with the document read back in that locale; a create on a localized
  collection answered the raw `{ en: ... }` object, which a String cannot carry.
- cms: an update of a localized collection naming a field the collection does not have is refused
  as `INVALID_INPUT` "Invalid field name: nope", as on other collections; with a locale it reached
  Postgres and came back as an `INTERNAL` "column does not exist".
- cms: a REST filter on a date field or timestamp column that is not a date (`?starts=nope`)
  answers 400 "Invalid filter value for starts: must be an ISO 8601 date"; it answered 500
  "Invalid time value". The admin list drops such a `filter_<name>`, as it drops a filter on a
  field that does not exist, and shows every row; it showed none.
- cms: an update with nothing left to set (`update({ data: {} })`, `PATCH {}`, or a plugin-nested-docs
  update that sent only `breadcrumbs`, which the plugin drops) returns the document and still runs
  the change hooks; it failed with "syntax error at or near WHERE" (REST answered 400 with that
  text). A Local API update of an id that does not exist (or is deleted) is `NOT_FOUND`; it handed
  `undefined` to the after hooks and could fail as `INTERNAL` "Cannot read properties of undefined".

- cms: a `json` field takes the value itself (an array, object, number or boolean) as well as JSON
  text, over REST, the admin's validator and the Local API; REST refused anything but text. A
  `date` field passed to the Local API as a `Date` is written as its UTC time.
- cms: the admin escapes a select field's name in the list filter, the page numbers in the list
  pagination, a media field's stored focal point and its variant widths and heights. They were
  printed raw; for the numbers and identifier names they hold in normal use the page is unchanged.

### Known gaps

- cms: the Local API's `DocumentData` type has no room for a value per locale, so TypeScript
  callers writing `{ en: 'Hello', es: 'Hola' }` without a locale need a cast; the runtime takes it.
  A localized `json` field whose value is an object keyed only by locale codes is read as one
  value per locale when written without a locale.
- cms: with `fallback: false`, `?search=` (and the Local API `search`) still matches text in any
  locale, so a row can come back with the searched field `null` in the locale asked for.
- cms: a Local API `find` filter on a date (`where: { due: '2026-12-01T10:00' }`) reads a zone-less
  time in the Node process's zone; writes on every path, and REST and admin filters, read it as
  UTC. GraphQL list queries take no filters.
- cms: validation runs before the `beforeChange` hooks, so a value a `beforeChange` hook writes
  is not checked, on any path. `api.updateGlobal` and `publish` with no data still run no field
  validation, and publishing a draft does not check that its required fields are filled.
- cms: a relation with `hasMany: true` has a single UUID column and is validated as one UUID.
- cms: a `json` field written through the Local API as JSON text (`meta: '{"a":1}'`) is stored as
  one JSON string, not the object it holds (checked in Postgres); pass the value itself. REST and
  the media upload's `sizes` send text the same way and are likely affected; not checked.
- cms: `defaultValue` is applied by the application, not the database: the generated DDL has no
  `DEFAULT`, so rows inserted with raw SQL, and existing rows when a column is added, get `NULL`.
  Defaults inside group, array and blocks fields are not filled, and nothing warns about one.
- plugin-nested-docs: deleting a page leaves its children pointing at it. Their stored trail
  keeps it until the child is saved again, which drops it from the trail but keeps the parent id.
  Whether a delete should move children to the root, be refused, or stay as it is is open.
- plugin-nested-docs: a move or rename rewrites the pages below it one at a time, two queries
  each, inside the write's transaction, and tree writes to the collection wait for it. Renaming a
  root with 2,000 children took about 22 s on a loaded machine.
- plugin-nested-docs: autosave runs the change hooks, so on a drafts collection renaming a draft
  rewrites the stored breadcrumbs of its published children (found by reading the code, not tested).
- cms: the publish scheduler publishes with one `UPDATE` and runs no hooks, so fields'
  `afterChange` and the collection's change hooks run on a manual publish only.
- cms: unpublishing runs the `beforeUnpublish`/`afterUnpublish` hooks only, not the change hooks,
  so plugin-nested-docs does not touch breadcrumbs on an unpublish.
