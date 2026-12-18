# @valencets/plugin-seo — Agent Guide

CMS plugin (config transformer, peer dep on `@valencets/cms`). `seoPlugin(opts)` returns
`(config: CmsConfig) => CmsConfig` that appends an `seo` group (metaTitle, metaDescription, ogImage,
noIndex) to targeted collections and optionally a `beforeChange` auto-title hook
(`titleField` + `defaults.metaTitleSuffix`) that fills `data.seo.metaTitle` (the group is one JSONB
column) when it is empty, cut to 60 characters, and leaves updates that send no `seo` alone.
Idempotent: skips collections that already have an `seo` field. Repo-wide rules: root `AGENTS.md`.
