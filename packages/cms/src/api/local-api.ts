import { ResultAsync, errAsync, okAsync } from '@valencets/resultkit'
import type { DbPool } from '@valencets/db'
import type { CollectionRegistry, GlobalRegistry } from '../schema/registry.js'
import type { CmsError } from '../schema/types.js'
import type { DocumentRow, DocumentData } from '../db/query-builder.js'
import type { PaginatedResult, SqlValue, WhereClause } from '../db/query-types.js'
import type { HookArgs, HookData, HookDb, HookFunction } from '../hooks/hook-types.js'
import type { CollectionConfig } from '../schema/collection.js'
import type { QueryBuilderFactory } from '../db/query-builder.js'
import type { FieldConfig } from '../schema/field-types.js'
import type { AccessArgs } from '../access/access-types.js'
import { createQueryBuilder } from '../db/query-builder.js'
import { CmsErrorCode, StatusCode } from '../schema/types.js'
import { flattenFields } from '../schema/field-utils.js'
import { applyFieldDefaults, fieldDefault } from '../schema/field-defaults.js'
import { getValidFieldNames, isAllowedField, isValidIdentifier } from '../db/sql-sanitize.js'
import { safeQuery } from '../db/safe-query.js'
import { runHooks } from '../hooks/hook-runner.js'
import { runFieldHooks } from '../hooks/field-hook-runner.js'
import { runBeforeValidate } from '../hooks/before-validate.js'
import { validateDocument } from '../validation/validate-document.js'
import type { ValidationMode } from '../validation/validate-document.js'

// An UPDATE must set something; this sets nothing and still returns the row
const NO_OP_SET = '"id" = "id"'

export interface FindArgs {
  readonly collection: string
  readonly where?: Record<string, string | number | boolean | null> | undefined
  readonly whereClause?: WhereClause | undefined
  readonly orderBy?: { field: string; direction: 'asc' | 'desc' } | undefined
  readonly page?: number | undefined
  readonly perPage?: number | undefined
  readonly search?: string | undefined
  readonly limit?: number | undefined
  readonly filters?: Record<string, string> | undefined
  readonly includeDrafts?: boolean | undefined
  readonly locale?: string | undefined
}

interface FindByIDArgs {
  readonly collection: string
  readonly id: string
  readonly whereClause?: WhereClause | undefined
  /** Also match drafts on versioned collections (admin lookups). Public reads leave this off. */
  readonly includeDrafts?: boolean | undefined
  /** Read localized fields in this locale, falling back to the default locale unless `localization.fallback` is false. */
  readonly locale?: string | undefined
}

interface CreateArgs {
  readonly collection: string
  readonly data: DocumentData
  readonly draft?: boolean | undefined
  readonly locale?: string | undefined
  /** The caller already ran the collection's `beforeValidate` hooks on `data` (the REST API and the admin do, before they validate). */
  readonly skipBeforeValidate?: boolean | undefined
  /** The caller already checked `data` against the collection's fields (the REST API and the admin do, with the same schemas). */
  readonly skipValidation?: boolean | undefined
}

interface UpdateArgs {
  readonly collection: string
  readonly id: string
  readonly data: DocumentData
  readonly publish?: boolean | undefined
  readonly draft?: boolean | undefined
  readonly locale?: string | undefined
  /** The caller already ran the collection's `beforeValidate` hooks on `data` (the REST API and the admin do, before they validate). */
  readonly skipBeforeValidate?: boolean | undefined
  /** The caller already checked `data` against the collection's fields (the REST API and the admin do, with the same schemas). */
  readonly skipValidation?: boolean | undefined
}

interface DeleteArgs {
  readonly collection: string
  readonly id: string
}

interface CountArgs {
  readonly collection: string
  readonly where?: Record<string, string | number | boolean | null> | undefined
}

interface FindGlobalArgs {
  readonly slug: string
}

interface UpdateGlobalArgs {
  readonly slug: string
  readonly data: DocumentData
}

interface UnpublishArgs {
  readonly collection: string
  readonly id: string
}

export interface LocalApi {
  find (args: FindArgs): ResultAsync<DocumentRow[] | PaginatedResult<DocumentRow>, CmsError>
  findByID (args: FindByIDArgs): ResultAsync<DocumentRow | null, CmsError>
  create (args: CreateArgs): ResultAsync<DocumentRow, CmsError>
  update (args: UpdateArgs): ResultAsync<DocumentRow, CmsError>
  delete (args: DeleteArgs): ResultAsync<DocumentRow, CmsError>
  count (args: CountArgs): ResultAsync<number, CmsError>
  findGlobal (args: FindGlobalArgs): ResultAsync<DocumentRow | null, CmsError>
  updateGlobal (args: UpdateGlobalArgs): ResultAsync<DocumentRow, CmsError>
  unpublish (args: UnpublishArgs): ResultAsync<DocumentRow, CmsError>
}

function runAfterHooks (
  hooks: readonly HookFunction[] | undefined,
  result: DocumentRow,
  id: string,
  collectionSlug: string
): ResultAsync<DocumentRow, CmsError> {
  if (hooks && hooks.length > 0) {
    return runHooks(hooks, { data: result, id, collection: collectionSlug })
      .map(() => result)
  }
  return okAsync(result)
}

function executeWithHooks (
  beforeHooks: readonly HookFunction[] | undefined,
  afterHooks: readonly HookFunction[] | undefined,
  data: DocumentData,
  id: string,
  collectionSlug: string,
  execute: (finalData: DocumentData) => ResultAsync<DocumentRow, CmsError>
): ResultAsync<DocumentRow, CmsError> {
  const beforeResult = (beforeHooks && beforeHooks.length > 0)
    ? runHooks(beforeHooks, { data, id, collection: collectionSlug })
      .andThen((hookData) => execute(hookData as DocumentData))
    : execute(data)

  return beforeResult.andThen((result) => runAfterHooks(afterHooks, result, id, collectionSlug))
}

function runHookList (
  hooks: readonly HookFunction[] | undefined,
  args: HookArgs
): ResultAsync<HookData, CmsError> {
  return hooks && hooks.length > 0 ? runHooks(hooks, args) : okAsync(args.data)
}

interface WriteHookContext {
  readonly col: CollectionConfig
  readonly id: string | undefined
  readonly db?: HookDb | undefined
}

// The collection, then its fields, so a field hook has the last word on its own value.
function runBeforeChange (ctx: WriteHookContext, data: HookData): ResultAsync<HookData, CmsError> {
  return runHookList(ctx.col.hooks?.beforeChange, { data, id: ctx.id, collection: ctx.col.slug, db: ctx.db })
    .andThen((colData) => runFieldHooks('beforeChange', ctx.col.fields, colData, ctx.id, ctx.col.slug, ctx.db))
}

// Mirrors runBeforeChange: fields, then the collection. What the last hook returns is what the caller gets.
function runAfterChange (ctx: WriteHookContext, row: DocumentRow, id: string): ResultAsync<DocumentRow, CmsError> {
  return runFieldHooks('afterChange', ctx.col.fields, row, id, ctx.col.slug, ctx.db)
    .andThen((fieldRow) => runHookList(ctx.col.hooks?.afterChange, { data: fieldRow, id, collection: ctx.col.slug, db: ctx.db }))
    .map((finalRow) => finalRow as DocumentRow)
}

// First key of the two-key advisory locks taken by HookDb.lock; the second is the collection's hash
const HOOK_LOCK_CLASS = 726152

function createHookDb (qb: QueryBuilderFactory, txPool: DbPool): HookDb {
  return {
    lock: (collection) => safeQuery<unknown[]>(txPool, `SELECT 1 FROM pg_advisory_xact_lock(${HOOK_LOCK_CLASS}, hashtext($1))`, [collection])
      .map(() => undefined),
    findByID: (collection, id) => qb.query(collection).includeDrafts().where('id', id).first(),
    find: (collection, where) => Object.entries(where)
      .reduce((builder, [name, value]) => builder.where(name, value), qb.query(collection).includeDrafts())
      .all(),
    update: (collection, id, data) => qb.query(collection).includeDrafts().where('id', id).update(data as DocumentData)
  }
}

function applyFieldAfterRead (
  fields: readonly FieldConfig[],
  rows: readonly DocumentRow[],
  collection: string
): ResultAsync<DocumentRow[], CmsError> {
  const hasAfterRead = fields.some(f => f.hooks?.afterRead && f.hooks.afterRead.length > 0)
  if (!hasAfterRead) return okAsync([...rows])

  let result = okAsync<DocumentRow[], CmsError>([])
  for (const row of rows) {
    result = result.andThen((acc) =>
      runFieldHooks('afterRead', fields, row, row.id as string | undefined, collection)
        .map((transformed) => [...acc, transformed as DocumentRow])
    )
  }
  return result
}

// A value written with no locale that already names its locales ({ en: 'Hello', es: 'Hola' }):
// a plain object whose keys are all configured locale codes. Anything else is one locale's value.
function isLocaleValues (value: unknown, localeCodes: ReadonlySet<string> | undefined): boolean {
  if (localeCodes === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  const keys = Object.keys(value)
  return keys.length > 0 && keys.every(k => localeCodes.has(k))
}

// Localized fields whose value names its locales, so validation checks it locale by locale
function localeValueNames (data: DocumentData, fields: readonly FieldConfig[], keepLocaleValues: ReadonlySet<string> | undefined): string[] {
  if (keepLocaleValues === undefined) return []
  const localizedNames = new Set(flattenFields(fields).filter(f => f.localized).map(f => f.name))
  return Object.keys(data).filter(key => localizedNames.has(key) && isLocaleValues(data[key], keepLocaleValues))
}

/** `keepLocaleValues`: the configured locale codes, when no locale was asked for and a value
 *  that already names its locales is stored as it is. */
function wrapLocalizedFields (
  data: DocumentData,
  fields: readonly FieldConfig[],
  locale: string,
  keepLocaleValues?: ReadonlySet<string>
): DocumentData {
  const localizedNames = new Set(flattenFields(fields).filter(f => f.localized).map(f => f.name))
  const wrapped: Record<string, SqlValue | { readonly [locale: string]: SqlValue }> = {}
  for (const [key, value] of Object.entries(data)) {
    if (localizedNames.has(key) && value !== null && value !== undefined && !isLocaleValues(value, keepLocaleValues)) {
      // An object, not a JSON string: the driver serializes JSONB parameters itself, so a
      // string would be stored as a JSON string and a later locale merge would make an array.
      wrapped[key] = { [locale]: value }
    } else {
      wrapped[key] = value
    }
  }
  return wrapped as DocumentData
}

function filterReadAccess (
  doc: DocumentRow,
  fields: readonly FieldConfig[],
  context: AccessArgs
): DocumentRow {
  const filtered: Record<string, SqlValue | undefined> = { ...doc }
  for (const f of fields) {
    if (f.access?.read) {
      const allowed = f.access.read(context)
      if (allowed === false) {
        delete filtered[f.name]
      }
    }
  }
  return filtered as DocumentRow
}

function filterWriteAccess (
  data: DocumentData,
  fields: readonly FieldConfig[],
  context: AccessArgs,
  operation: 'create' | 'update'
): DocumentData {
  const filtered: Record<string, SqlValue> = {}
  for (const [key, value] of Object.entries(data)) {
    const fieldConfig = fields.find(f => f.name === key)
    const accessFn = operation === 'create' ? fieldConfig?.access?.create : fieldConfig?.access?.update
    if (accessFn && !accessFn(context)) {
      // A create may not set this field, so it starts on its default rather than NULL;
      // an update leaves the stored value alone
      const fallback = operation === 'create' && fieldConfig !== undefined ? fieldDefault(fieldConfig) : undefined
      if (fallback !== undefined) filtered[key] = fallback
      continue
    }
    filtered[key] = value
  }
  return filtered
}

function mergeLocalizedUpdate (
  pool: DbPool,
  col: CollectionConfig,
  id: string,
  data: DocumentData,
  locale: string,
  keepLocaleValues?: ReadonlySet<string>
): ResultAsync<DocumentRow | undefined, CmsError> {
  const slug = col.slug
  const localizedNames = new Set(flattenFields(col.fields).filter(f => f.localized).map(f => f.name))
  // The same names the plain update allows, so an unknown field is refused here, not by Postgres
  const allowedFields = getValidFieldNames(col)
  if (!isValidIdentifier(slug)) {
    return errAsync({ code: CmsErrorCode.INVALID_INPUT, message: `Invalid collection slug: ${slug}` })
  }
  if (!isValidIdentifier(locale)) {
    return errAsync({ code: CmsErrorCode.INVALID_INPUT, message: `Invalid locale: ${locale}` })
  }
  const setClauses: string[] = []
  const params: SqlValue[] = []
  let paramIdx = 0

  for (const [key, value] of Object.entries(data)) {
    if (!isAllowedField(key, allowedFields)) {
      return errAsync({ code: CmsErrorCode.INVALID_INPUT, message: `Invalid field name: ${key}` })
    }
    paramIdx++
    if (localizedNames.has(key) && isLocaleValues(value, keepLocaleValues)) {
      // Merged locale by locale, so the locales the value does not name are kept
      setClauses.push(`"${key}" = COALESCE("${key}", '{}'::jsonb) || $${paramIdx}::text::jsonb`)
      params.push(JSON.stringify(value))
    } else if (localizedNames.has(key)) {
      // Sent as JSON text: bound as plain text, an array or object became "[object Object]"
      // and a number or boolean a string
      setClauses.push(`"${key}" = COALESCE("${key}", '{}'::jsonb) || jsonb_build_object('${locale}', $${paramIdx}::text::jsonb)`)
      params.push(JSON.stringify(value ?? null))
    } else {
      setClauses.push(`"${key}" = $${paramIdx}`)
      params.push(value)
    }
  }

  paramIdx++
  params.push(id)
  // Nothing to set: a no-op that still finds, locks and returns the row
  const setSql = setClauses.length === 0 ? NO_OP_SET : setClauses.join(', ')
  const sql = `UPDATE "${slug}" SET ${setSql} WHERE "id" = $${paramIdx} AND "deleted_at" IS NULL RETURNING *`
  return safeQuery<DocumentRow[]>(pool, sql, params)
    .map(rows => rows[0] as DocumentRow | undefined)
}

function checkFields (
  fields: readonly FieldConfig[],
  data: DocumentData,
  mode: ValidationMode,
  keepLocaleValues: ReadonlySet<string> | undefined
): ResultAsync<DocumentData, CmsError> {
  const checked = validateDocument(fields, data, mode, localeValueNames(data, fields, keepLocaleValues))
  return checked.isOk() ? okAsync(checked.value) : errAsync(checked.error)
}

// UPDATE ... RETURNING gives no row for an id that is gone; the after hooks would get undefined
function foundRow (row: DocumentRow | undefined, collection: string, id: string): ResultAsync<DocumentRow, CmsError> {
  if (row === undefined) return errAsync({ code: CmsErrorCode.NOT_FOUND, message: `${collection} ${id} not found` })
  return okAsync(row)
}

/**
 * Wrap a transaction sql handle as a DbPool for use with query builder and safeQuery.
 * TransactionSql has the same query interface (unsafe, tagged template) as Sql.
 */
function txAsPool (tx: { unsafe: DbPool['sql']['unsafe'] }): DbPool {
  return { sql: tx as DbPool['sql'] }
}

/** Typed error wrapper for CmsError — avoids banned `as CmsError` cast in mapTxError. */
class CmsTxError extends Error {
  readonly cmsError: CmsError
  constructor (cmsError: CmsError) {
    super(cmsError.message)
    this.cmsError = cmsError
  }
}

/** Unwrap a ResultAsync inside a transaction — throws on Err to trigger rollback. */
async function unwrapTx<T> (result: ResultAsync<T, CmsError>): Promise<T> {
  return result.match(
    (d) => d,
    // eslint-disable-next-line no-restricted-syntax -- intentional throw to trigger transaction rollback
    (e) => { throw new CmsTxError(e) }
  )
}

/** Map a thrown error back to CmsError, preserving cmsError if set by unwrapTx. */
function mapTxError (e: unknown): CmsError {
  if (e instanceof CmsTxError) return e.cmsError
  return { code: CmsErrorCode.INTERNAL, message: e instanceof Error ? e.message : 'Transaction failed' }
}

/**
 * `options.fallback` (default true, from `localization.fallback`): a localized read in a
 * locale with no value gets the default locale's value; false gets null.
 *
 * With a `defaultLocale`, a create or update that names no locale writes localized fields in
 * the default locale. A value that already names its locales (`{ en: 'Hello', es: 'Hola' }`,
 * keys from `options.locales`, default just `defaultLocale`) is stored as it is on create and
 * merged into the stored locales on update.
 */
export function createLocalApi (
  pool: DbPool,
  collections: CollectionRegistry,
  globals: GlobalRegistry,
  defaultLocale?: string,
  options?: { readonly fallback?: boolean | undefined, readonly locales?: readonly string[] | undefined }
): LocalApi {
  const readOptions = { fallback: options?.fallback }
  const localeCodes: ReadonlySet<string> | undefined = defaultLocale === undefined
    ? undefined
    : new Set(options?.locales ?? [defaultLocale])
  const qb = createQueryBuilder(pool, collections, defaultLocale, readOptions)
  // Without localization a field marked localized keeps a plain column: a locale there would
  // wrap a write as { es: ... } ("[object Object]" in a TEXT column) or read with ->> from text
  const usedLocale = (locale: string | undefined): string | undefined => defaultLocale === undefined ? undefined : locale

  function applyReadFilter (doc: DocumentRow, collectionSlug: string): DocumentRow {
    const col = collections.get(collectionSlug)
    if (col.isErr()) return doc
    const context: AccessArgs = { id: doc.id }
    return filterReadAccess(doc, col.value.fields, context)
  }

  function applyWriteFilter (
    data: DocumentData,
    collectionSlug: string,
    operation: 'create' | 'update'
  ): DocumentData {
    const col = collections.get(collectionSlug)
    if (col.isErr()) return data
    const context: AccessArgs = {}
    return filterWriteAccess(data, col.value.fields, context, operation)
  }

  return {
    find (args) {
      const col = collections.get(args.collection)
      if (col.isErr()) return errAsync(col.error)

      const beforeReadHooks = col.value.hooks?.beforeRead
      const executeFind = (): ResultAsync<DocumentRow[] | PaginatedResult<DocumentRow>, CmsError> => {
        let builder = qb.query(args.collection)
        if (args.includeDrafts) builder = builder.includeDrafts()
        const locale = usedLocale(args.locale)
        if (locale) builder = builder.locale(locale)
        if (args.whereClause) builder = builder.whereClause(args.whereClause)
        if (args.where) {
          for (const [k, v] of Object.entries(args.where)) {
            builder = builder.where(k, v)
          }
        }
        if (args.filters) {
          for (const [k, v] of Object.entries(args.filters)) {
            if (v === '') continue
            const coerced = v === 'true' ? true : v === 'false' ? false : v
            builder = builder.where(k, coerced)
          }
        }
        if (args.search) builder = builder.search(args.search)
        if (args.orderBy) builder = builder.orderBy(args.orderBy.field, args.orderBy.direction)
        if (args.page !== undefined && args.perPage !== undefined) {
          return builder.page(args.page, args.perPage).andThen((paginated) =>
            applyFieldAfterRead(col.value.fields, paginated.docs, args.collection)
              .map((docs) => ({
                ...paginated,
                docs: docs.map((d) => applyReadFilter(d, args.collection))
              }))
          )
        }
        if (args.limit) builder = builder.limit(args.limit)
        return builder.all().andThen((rows) =>
          applyFieldAfterRead(col.value.fields, rows, args.collection)
            .map((docs) => docs.map((r) => applyReadFilter(r, args.collection)))
        )
      }

      if (beforeReadHooks && beforeReadHooks.length > 0) {
        return runHooks(beforeReadHooks, { data: {}, collection: args.collection })
          .andThen(() => executeFind())
      }
      return executeFind()
    },

    // Published-only by default so public by-ID reads never expose drafts; the admin opts in
    findByID (args) {
      const col = collections.get(args.collection)
      if (col.isErr()) return errAsync(col.error)

      const beforeReadHooks = col.value.hooks?.beforeRead
      const query = qb.query(args.collection)
      const locale = usedLocale(args.locale)
      const base = locale ? query.locale(locale) : query
      const executeFindByID = (): ResultAsync<DocumentRow | null, CmsError> =>
        (args.includeDrafts === true ? base.includeDrafts() : base)
          .where('id', args.id)
          .whereClause(args.whereClause ?? {})
          .first()
          .andThen((row) => {
            if (row === null) return okAsync(null)
            return applyFieldAfterRead(col.value.fields, [row], args.collection)
              .map((rows) => {
                const doc = rows[0] ?? null
                return doc ? applyReadFilter(doc, args.collection) : null
              })
          })

      if (beforeReadHooks && beforeReadHooks.length > 0) {
        return runHooks(beforeReadHooks, { data: {}, id: args.id, collection: args.collection })
          .andThen(() => executeFindByID())
      }
      return executeFindByID()
    },

    create (args) {
      const col = collections.get(args.collection)
      if (col.isErr()) return errAsync(col.error)
      const isVersioned = col.value.versions?.drafts === true
      const given: DocumentData = applyFieldDefaults(col.value.fields, args.data)

      const data = isVersioned && args.draft
        ? { ...given, _status: StatusCode.DRAFT }
        : isVersioned
          // Published at once: a schedule has nothing left to do, and kept it
          // would republish the document after a later unpublish.
          ? { ...given, _status: StatusCode.PUBLISHED, publish_at: null }
          : given

      const fields = col.value.fields
      const locale = usedLocale(args.locale)

      const executeCreate = (createData: DocumentData): ResultAsync<DocumentRow, CmsError> =>
        ResultAsync.fromPromise(
          pool.sql.begin(async (tx) => {
            const txPool = txAsPool(tx)
            const txQb = createQueryBuilder(txPool, collections, defaultLocale, readOptions)
            const ctx: WriteHookContext = { col: col.value, id: undefined, db: createHookDb(txQb, txPool) }

            const changedData = await unwrapTx(runBeforeChange(ctx, createData))
            const filteredData = applyWriteFilter(changedData as DocumentData, args.collection, 'create')
            // Wrapped last, as update merges last: the hooks see the value written, not { [locale]: value }.
            // No locale means the default one: a bare value in the JSONB column read null in every locale.
            const insertData = locale
              ? wrapLocalizedFields(filteredData, fields, locale)
              : defaultLocale !== undefined ? wrapLocalizedFields(filteredData, fields, defaultLocale, localeCodes) : filteredData
            const result = await unwrapTx(txQb.query(args.collection).insert(insertData))
            const afterResult = await unwrapTx(runAfterChange(ctx, result, result.id))
            return applyReadFilter(afterResult, args.collection)
          }),
          mapTxError
        )

      // Checked after beforeValidate, as REST does; drafts may leave required fields out
      const mode: ValidationMode = isVersioned && args.draft ? 'draft' : 'create'
      const keepLocaleValues = locale === undefined ? localeCodes : undefined
      const checkThenCreate = (checkData: DocumentData): ResultAsync<DocumentRow, CmsError> => args.skipValidation === true
        ? executeCreate(checkData)
        : checkFields(fields, checkData, mode, keepLocaleValues).andThen(executeCreate)

      if (args.skipBeforeValidate === true) return checkThenCreate(data)
      return runBeforeValidate(col.value, data)
        .andThen((validatedData) => checkThenCreate(validatedData as DocumentData))
    },

    update (args) {
      const col = collections.get(args.collection)
      if (col.isErr()) return errAsync(col.error)
      const isVersioned = col.value.versions?.drafts === true

      let data = args.data
      if (isVersioned && args.publish) {
        // Publishing by hand cancels any pending schedule.
        data = { ...data, _status: StatusCode.PUBLISHED, publish_at: null }
      } else if (isVersioned && args.draft) {
        data = { ...data, _status: StatusCode.DRAFT }
      }

      data = applyWriteFilter(data, args.collection, 'update')

      const localizedNames = new Set(flattenFields(col.value.fields).filter(f => f.localized).map(f => f.name))
      // No locale means the default one; replacing the column would drop the other locales
      const locale = usedLocale(args.locale)
      const mergeLocale = localizedNames.size > 0 ? locale ?? defaultLocale : undefined
      const keepLocaleValues = locale === undefined ? localeCodes : undefined

      const executeUpdate = (updateData: DocumentData): ResultAsync<DocumentRow, CmsError> =>
        ResultAsync.fromPromise(
          pool.sql.begin(async (tx) => {
            const txPool = txAsPool(tx)
            const txQb = createQueryBuilder(txPool, collections, defaultLocale, readOptions)
            // With a locale, localized columns merge that one locale into their JSONB; the hooks
            // around the write are the same either way.
            const write = (writeData: DocumentData): ResultAsync<DocumentRow, CmsError> => (mergeLocale
              ? mergeLocalizedUpdate(txPool, col.value, args.id, writeData, mergeLocale, keepLocaleValues)
              : txQb.query(args.collection).includeDrafts().where('id', args.id).update<DocumentRow | undefined>(writeData)
            ).andThen(row => foundRow(row, args.collection, args.id))

            const ctx: WriteHookContext = { col: col.value, id: args.id, db: createHookDb(txQb, txPool) }
            const changedData = await unwrapTx(runBeforeChange(ctx, updateData)) as DocumentData

            // Writes by ID address the row whatever its status (drafts are edited and published by ID).
            // Publishing runs its own hooks right around the write, inside the change hooks.
            const publishHooks = isVersioned && args.publish ? col.value.hooks : undefined
            const result = await unwrapTx(publishHooks
              ? executeWithHooks(publishHooks.beforePublish, publishHooks.afterPublish, changedData, args.id, args.collection, write)
              : write(changedData))
            const afterResult = await unwrapTx(runAfterChange(ctx, result, args.id))
            return applyReadFilter(afterResult, args.collection)
          }),
          mapTxError
        )

      // Only the fields sent are checked, so a partial update need not repeat required fields
      const checkThenUpdate = (checkData: DocumentData): ResultAsync<DocumentRow, CmsError> => args.skipValidation === true
        ? executeUpdate(checkData)
        : checkFields(col.value.fields, checkData, 'update', keepLocaleValues).andThen(executeUpdate)

      if (args.skipBeforeValidate === true) return checkThenUpdate(data)
      return runBeforeValidate(col.value, data, args.id)
        .andThen((validatedData) => checkThenUpdate(validatedData as DocumentData))
    },

    delete (args) {
      const col = collections.get(args.collection)
      if (col.isErr()) return errAsync(col.error)

      const beforeDeleteHooks = col.value.hooks?.beforeDelete
      const afterDeleteHooks = col.value.hooks?.afterDelete

      const executeDelete = (): ResultAsync<DocumentRow, CmsError> =>
        ResultAsync.fromPromise(
          pool.sql.begin(async (tx) => {
            const txPool = txAsPool(tx)
            const txQb = createQueryBuilder(txPool, collections, defaultLocale, readOptions)

            const result = await unwrapTx(
              txQb.query(args.collection).includeDrafts().where('id', args.id).delete()
            )
            return unwrapTx(runAfterHooks(afterDeleteHooks, result, args.id, args.collection))
          }),
          mapTxError
        )

      if (beforeDeleteHooks && beforeDeleteHooks.length > 0) {
        return runHooks(beforeDeleteHooks, { data: {}, id: args.id, collection: args.collection })
          .andThen(() => executeDelete())
      }
      return executeDelete()
    },

    count (args) {
      let builder = qb.query(args.collection)
      if (args.where) {
        for (const [k, v] of Object.entries(args.where)) {
          builder = builder.where(k, v)
        }
      }
      return builder.count()
    },

    findGlobal (args) {
      const check = globals.get(args.slug)
      if (check.isErr()) return errAsync(check.error)
      if (!isValidIdentifier(args.slug)) {
        return errAsync({ code: CmsErrorCode.INVALID_INPUT, message: `Invalid global slug: ${args.slug}` })
      }
      const table = `"global_${args.slug}"`
      return safeQuery<DocumentRow[]>(pool, `SELECT * FROM ${table} WHERE "deleted_at" IS NULL LIMIT 1`, [])
        .map(rows => rows[0] ?? null)
    },

    updateGlobal (args) {
      const check = globals.get(args.slug)
      if (check.isErr()) return errAsync(check.error)
      if (!isValidIdentifier(args.slug)) {
        return errAsync({ code: CmsErrorCode.INVALID_INPUT, message: `Invalid global slug: ${args.slug}` })
      }
      const globalConfig = check.value
      const allowedNames = new Set(globalConfig.fields.map(f => f.name))
      const keys = Object.keys(args.data)
      for (const k of keys) {
        if (!allowedNames.has(k) || !isValidIdentifier(k)) {
          return errAsync({ code: CmsErrorCode.INVALID_INPUT, message: `Invalid field: ${k}` })
        }
      }
      const setClauses = keys.map((k, i) => `"${k}" = $${i + 1}`).join(', ')
      const params = Object.values(args.data)
      const table = `"global_${args.slug}"`
      return ResultAsync.fromPromise(
        pool.sql.begin(async (tx) => {
          const txPool = txAsPool(tx)
          const rows = await unwrapTx(
            safeQuery<DocumentRow[]>(txPool, `UPDATE ${table} SET ${setClauses} WHERE "deleted_at" IS NULL RETURNING *`, params)
          )
          return rows[0] as DocumentRow
        }),
        mapTxError
      )
    },

    unpublish (args) {
      const col = collections.get(args.collection)
      if (col.isErr()) return errAsync(col.error)

      // An unpublished document waits to be published by hand; a stale schedule
      // (possibly in the past) would put it straight back on the next tick.
      const unpublishData: DocumentData = { _status: StatusCode.DRAFT, publish_at: null }

      return ResultAsync.fromPromise(
        pool.sql.begin(async (tx) => {
          const txPool = txAsPool(tx)
          const txQb = createQueryBuilder(txPool, collections, defaultLocale, readOptions)

          if (col.value.hooks) {
            return unwrapTx(executeWithHooks(
              col.value.hooks.beforeUnpublish,
              col.value.hooks.afterUnpublish,
              unpublishData,
              args.id,
              args.collection,
              (finalData) => txQb.query(args.collection).where('id', args.id).includeDrafts().update(finalData)
            ))
          }

          return unwrapTx(
            txQb.query(args.collection)
              .where('id', args.id)
              .includeDrafts()
              .update(unpublishData)
          )
        }),
        mapTxError
      )
    }
  }
}
