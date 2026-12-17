# @valencets/graphql — Agent Guide

GraphQL endpoint derived from CMS collections. Deps: `@valencets/cms`, `graphql`, `@valencets/resultkit`.
Enabled via `graphql: true` in `valence.config.ts`. Repo-wide rules: root `AGENTS.md`.

## Modules

- `type-builder.ts` — `fieldToGraphQLType`: FieldConfig → GraphQL type (scalars, lists, nested objects).
- `schema-generator.ts` — `generateGraphQLSchema`: collections → SDL with per-collection Query fields
  (singular by id, plural with filters) and CRUD Mutations. `create<Type>` takes `<Type>Input` (required fields
  non-null unless they have a default); `update<Type>` takes `<Type>UpdateInput`, every field optional. `singularize`/`capitalize` naming helpers —
  keep in sync with codegen naming in `@valencets/valence`.
- `resolver-builder.ts` — `buildCollectionResolvers`: resolvers delegate to the CMS **Local API**, so
  validation, hooks, and access control are identical to REST. Never query the pool directly here.
  With `{ localization }` (passed by `createGraphQLRoutes` from `cms.localization`), the list and
  single-document `locale` argument must be a configured code (else `Invalid locale: <code>`,
  `BAD_USER_INPUT`, no read), and a read without one uses `defaultLocale`: a GraphQL scalar cannot
  carry the stored `{ en: ... }` object. Fallback comes from the Local API, as in REST.
  `create<Type>`/`update<Type>` take the same `locale` (checked before writing, default
  `defaultLocale`) and answer with the document read back in it (`readBackIn`), because the written
  row holds the whole locale object.
  Every Local API error is thrown as a `GraphQLError` with `extensions.code` = its `CmsError` code
  (`cmsGraphQLError`); a refused write is `INVALID_INPUT` "Validation failed: ...", as in REST. Group,
  array and blocks inputs are Strings in the schema and are decoded from JSON text (`decodeJsonText`)
  before the Local API sees them.
- `handler.ts` — `createGraphQLHandler`/`createGraphQLRoutes`: `POST /graphql`. Bodies are read with cms
  `safeReadBody` (1 MB cap; 413 above it, 400 on a broken or dropped stream, never a rejection),
  Result-based error mapping to GraphQL errors.

## Hard rules

- All data access goes through the Local API — bypassing it would skip access control and hooks.
- Errors surface as GraphQL `errors` entries, never thrown.
