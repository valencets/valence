# @valencets/plugin-nested-docs — Agent Guide

CMS plugin (config transformer, peer dep on `@valencets/cms`). `nestedDocsPlugin(opts)` injects into
targeted collections: a self-referencing `parent` relation field, a `breadcrumbs` json field, and an
`afterChange` hook that stores the breadcrumb trail (field names configurable via `parentField`/
`breadcrumbField`/`labelField`). Idempotent: skips collections that already carry the fields.
The hook uses `args.db` (the write's transaction): it walks the parent chain, stores
`[{ id, label }]` root first, rewrites descendants when the trail changed, and rejects a parent
loop (the write rolls back). A `beforeChange` hook takes `args.db.lock(slug)` so tree writes take
turns and concurrent opposite moves cannot both pass. It goes first, ahead of the collection's own
`beforeChange` hooks: a user hook that wrote a row through `args.db` and then waited for the lock
would deadlock with a tree write (tests/integration/nested-docs-lock-order.integration.test.ts). Limits: 100 levels, 10,000 rewritten
descendants, each refused with its own message. The 100-level check also runs on every page the
rewrite walks whose new trail is past the limit and longer than the trail stored on that page's
own row (never the saved page's data, which the caller sends; a stored trail counts only when it
ends with the new trail's ids from the saved page down, `isOwnTrail`), so a move never leaves a page below
it that cannot save, and a rename still goes through in a tree already too deep; it adds no query.
The `beforeChange` lock hook also drops a `breadcrumbs` value from the write: only the plugin
writes it, so the trail `afterChange` sees is the one stored before the write. An update left with
nothing to set still writes (`SET "id" = "id"` in cms) so the hooks run and the trail is recomputed. A localized label is read in
`config.localization.defaultLocale` first. No runtime service beyond those hooks. Repo-wide rules: root `AGENTS.md`.
