# @valencets/plugin-nested-docs — Agent Guide

CMS plugin (config transformer, peer dep on `@valencets/cms`). `nestedDocsPlugin(opts)` injects into
targeted collections: a self-referencing `parent` relation field, a `breadcrumbs` json field, and an
`afterChange` hook that stores the breadcrumb trail (field names configurable via `parentField`/
`breadcrumbField`/`labelField`). Idempotent: skips collections that already carry the fields.
The hook uses `args.db` (the write's transaction): it walks the parent chain, stores
`[{ id, label }]` root first, rewrites descendants when the trail changed, and rejects a parent
loop (the write rolls back). No runtime service beyond that hook. Repo-wide rules: root `AGENTS.md`.
