import { ok, err } from '@valencets/resultkit'
import type { Result } from '@valencets/resultkit'
import type { CollectionConfig } from '../schema/collection.js'
import type { FieldConfig } from '../schema/field-types.js'
import { CmsErrorCode } from '../schema/types.js'
import type { CmsError } from '../schema/types.js'
import { getColumnType, getColumnConstraints, getSelectCheck } from './column-map.js'
import { isValidIdentifier } from './sql-sanitize.js'
import { getUploadConfig, injectMediaFields } from '../media/media-config.js'
import { injectAuthFields } from '../auth/auth-config.js'
import { flattenFields } from '../schema/field-utils.js'

export interface MigrationOutput {
  readonly name: string
  readonly up: string
  readonly down: string
}

const SEARCHABLE_FIELD_TYPES = new Set(['text', 'textarea', 'richtext', 'slug', 'email'])

function checkIdentifier (name: string): CmsError | null {
  if (!isValidIdentifier(name)) {
    return { code: CmsErrorCode.INVALID_INPUT, message: `Invalid SQL identifier: ${name}` }
  }
  return null
}

function resolveColumnType (f: FieldConfig, hasLocalization: boolean): string {
  return hasLocalization && f.localized ? 'JSONB' : getColumnType(f)
}

function buildColumnDef (f: FieldConfig, hasLocalization: boolean): Result<string, CmsError> {
  const idErr = checkIdentifier(f.name)
  if (idErr) return err(idErr)
  const colType = resolveColumnType(f, hasLocalization)
  const constraints = getColumnConstraints(f, colType === 'JSONB')
  const parts = [`"${f.name}" ${colType}`]
  if (constraints) parts.push(constraints)
  return ok(parts.join(' '))
}

function buildForeignKeys (fields: readonly FieldConfig[]): Result<string[], CmsError> {
  const fks: string[] = []
  for (const f of fields) {
    if ((f.type === 'relation' || f.type === 'media') && 'relationTo' in f) {
      const nameErr = checkIdentifier(f.name)
      if (nameErr) return err(nameErr)
      const relErr = checkIdentifier(f.relationTo)
      if (relErr) return err(relErr)
      fks.push(`  FOREIGN KEY ("${f.name}") REFERENCES "${f.relationTo}"("id")`)
    }
  }
  return ok(fks)
}

function buildIndexStatements (collection: CollectionConfig): Result<string[], CmsError> {
  const slugErr = checkIdentifier(collection.slug)
  if (slugErr) return err(slugErr)
  const statements: string[] = []
  for (const f of flattenFields(collection.fields)) {
    const needsIndex = f.index === true || f.type === 'relation' || f.type === 'media'
    if (needsIndex) {
      const nameErr = checkIdentifier(f.name)
      if (nameErr) return err(nameErr)
      statements.push(
        `CREATE INDEX IF NOT EXISTS "idx_${collection.slug}_${f.name}" ON "${collection.slug}" ("${f.name}");`
      )
    }
  }
  return ok(statements)
}

// Hidden fields (an auth collection's password_hash) stay out of the search
// index: nobody should find a user by typing part of their hash.
function getSearchableFields (collection: CollectionConfig): readonly FieldConfig[] {
  return flattenFields(collection.fields).filter(f => SEARCHABLE_FIELD_TYPES.has(f.type) && f.hidden !== true)
}

// A localized column is JSONB ({ "en": ..., "es": ... }); COALESCE with '' would make Postgres
// parse '' as JSON and reject every write. to_tsvector(jsonb) indexes every locale's strings.
function buildTsvectorExpression (fields: readonly FieldConfig[], hasLocalization: boolean): string {
  return fields
    .map(f => resolveColumnType(f, hasLocalization) === 'JSONB'
      ? `to_tsvector('english', COALESCE(NEW."${f.name}", '{}'::jsonb))`
      : `to_tsvector('english', COALESCE(NEW."${f.name}", ''))`)
    .join(' || ')
}

function buildSearchStatements (collection: CollectionConfig, hasLocalization: boolean, replaceTrigger = false): string[] {
  const slug = collection.slug
  const searchFields = getSearchableFields(collection)
  if (searchFields.length === 0) return []

  const indexName = `${slug}_search_idx`
  const functionName = `${slug}_search_update`
  const triggerName = `${slug}_search_update`
  const tsvectorExpr = buildTsvectorExpression(searchFields, hasLocalization)

  return [
    '',
    `CREATE INDEX IF NOT EXISTS "${indexName}" ON "${slug}" USING GIN (search_vector);`,
    '',
    `CREATE OR REPLACE FUNCTION ${functionName}() RETURNS trigger AS $$`,
    'BEGIN',
    `  NEW.search_vector := ${tsvectorExpr};`,
    '  RETURN NEW;',
    'END;',
    '$$ LANGUAGE plpgsql;',
    '',
    ...(replaceTrigger ? [`DROP TRIGGER IF EXISTS "${triggerName}" ON "${slug}";`] : []),
    `CREATE TRIGGER "${triggerName}"`,
    `  BEFORE INSERT OR UPDATE ON "${slug}"`,
    `  FOR EACH ROW EXECUTE FUNCTION ${functionName}();`
  ]
}

interface ColumnEntry {
  readonly name: string
  readonly def: string
}

function buildSystemColumns (collection: CollectionConfig): ColumnEntry[] {
  const entries: ColumnEntry[] = []
  const uploadConfig = getUploadConfig(collection)
  if (uploadConfig !== null) {
    if (uploadConfig.focalPoint) {
      entries.push({ name: 'focalX', def: '"focalX" NUMERIC DEFAULT 0.5' })
      entries.push({ name: 'focalY', def: '"focalY" NUMERIC DEFAULT 0.5' })
    }
    if (uploadConfig.imageSizes && uploadConfig.imageSizes.length > 0) {
      entries.push({ name: 'sizes', def: '"sizes" JSONB' })
    }
  }
  if (collection.versions?.drafts) {
    entries.push({ name: '_status', def: '"_status" TEXT NOT NULL DEFAULT \'draft\' CHECK ("_status" IN (\'draft\', \'published\'))' })
    entries.push({ name: 'publish_at', def: '"publish_at" TIMESTAMPTZ' })
  }
  if (collection.timestamps) {
    entries.push({ name: 'created_at', def: '"created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()' })
    entries.push({ name: 'updated_at', def: '"updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()' })
  }
  entries.push({ name: 'deleted_at', def: '"deleted_at" TIMESTAMPTZ' })
  if (getSearchableFields(collection).length > 0) {
    entries.push({ name: 'search_vector', def: '"search_vector" TSVECTOR' })
  }
  return entries
}

// Every column the CMS writes for a collection, in table order.
function buildColumnEntries (collection: CollectionConfig, hasLocalization: boolean): Result<ColumnEntry[], CmsError> {
  const entries: ColumnEntry[] = [{ name: 'id', def: '"id" UUID PRIMARY KEY DEFAULT gen_random_uuid()' }]
  for (const f of flattenFields(collection.fields)) {
    const colResult = buildColumnDef(f, hasLocalization)
    if (colResult.isErr()) return err(colResult.error)
    entries.push({ name: f.name, def: colResult.value })
  }
  return ok([...entries, ...buildSystemColumns(collection)])
}

export function generateCreateTableSql (inputCollection: CollectionConfig, hasLocalization?: boolean): string {
  // The same fields buildCms registers, so the table has the columns the CMS writes.
  const collection = injectMediaFields(inputCollection)
  const slugErr = checkIdentifier(collection.slug)
  if (slugErr) return `-- ERROR: ${slugErr.message}`

  const entriesResult = buildColumnEntries(collection, hasLocalization ?? false)
  if (entriesResult.isErr()) return `-- ERROR: ${entriesResult.error.message}`
  const columns = entriesResult.value.map(e => `  ${e.def}`)

  const fkResult = buildForeignKeys(flattenFields(collection.fields))
  if (fkResult.isErr()) return `-- ERROR: ${fkResult.error.message}`
  const allEntries = [...columns, ...fkResult.value]

  const parts: string[] = [
    `CREATE TABLE IF NOT EXISTS "${collection.slug}" (\n${allEntries.join(',\n')}\n);`
  ]

  const indexResult = buildIndexStatements(collection)
  if (indexResult.isErr()) return `-- ERROR: ${indexResult.error.message}`
  if (indexResult.value.length > 0) {
    parts.push('')
    parts.push(...indexResult.value)
  }

  const searchStatements = buildSearchStatements(collection, hasLocalization ?? false)
  if (searchStatements.length > 0) {
    parts.push(...searchStatements)
  }

  return parts.join('\n')
}

export interface SchemaChanges {
  readonly added: readonly FieldConfig[]
  readonly removed: readonly string[]
  readonly changed: readonly FieldConfig[]
}

export function generateAlterTableSql (slug: string, changes: SchemaChanges, hasLocalization?: boolean): string {
  const slugErr = checkIdentifier(slug)
  if (slugErr) return `-- ERROR: ${slugErr.message}`
  const statements: string[] = []

  for (const f of changes.added) {
    const colResult = buildColumnDef(f, hasLocalization ?? false)
    if (colResult.isErr()) return `-- ERROR: ${colResult.error.message}`
    statements.push(`ADD COLUMN ${colResult.value}`)
  }

  for (const name of changes.removed) {
    const nameErr = checkIdentifier(name)
    if (nameErr) return `-- ERROR: ${nameErr.message}`
    statements.push(`DROP COLUMN "${name}"`)
  }

  for (const f of changes.changed) {
    const nameErr = checkIdentifier(f.name)
    if (nameErr) return `-- ERROR: ${nameErr.message}`
    const colType = resolveColumnType(f, hasLocalization ?? false)
    statements.push(`ALTER COLUMN "${f.name}" TYPE ${colType}`)
  }

  if (statements.length === 0) return ''
  return `ALTER TABLE "${slug}"\n  ${statements.join(',\n  ')};`
}

export function generateCreateTable (collection: CollectionConfig, hasLocalization?: boolean): Result<MigrationOutput, CmsError> {
  const slugErr = checkIdentifier(collection.slug)
  if (slugErr) return err(slugErr)
  const timestamp = Date.now()
  return ok({
    name: `${timestamp}_create_${collection.slug}`,
    up: generateCreateTableSql(collection, hasLocalization),
    down: `DROP TABLE IF EXISTS "${collection.slug}" CASCADE;`
  })
}

/** Columns of the tables already in the database: table name to column name
 *  to type, as information_schema.columns.data_type reports it (text, jsonb, uuid, ...). */
export type ExistingTables = ReadonlyMap<string, ReadonlyMap<string, string>>

export interface SchemaSyncOptions {
  /** Set when the app has localization: localized fields become JSONB, and
   *  existing values are kept under this locale. */
  readonly defaultLocale?: string | undefined
}

export interface SchemaSyncPlan {
  /** The migration, or '' when the database already matches the config. */
  readonly sql: string
  /** Differences the migration leaves alone, for a person to decide. */
  readonly notes: readonly string[]
}

interface TableSync {
  readonly statements: readonly string[]
  readonly notes: readonly string[]
}

// Interpolated into SQL as a string literal, so only plain language tags.
const LOCALE_TAG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/

function referencedSlugs (collection: CollectionConfig): readonly string[] {
  return flattenFields(collection.fields).flatMap(f =>
    (f.type === 'relation' || f.type === 'media') && 'relationTo' in f ? [f.relationTo] : [])
}

// A new table's foreign keys need the tables they point at; cycles keep config order.
function orderByReferences (collections: readonly CollectionConfig[]): CollectionConfig[] {
  const pending = new Map(collections.map(c => [c.slug, c]))
  const ordered: CollectionConfig[] = []
  while (pending.size > 0) {
    const waiting = [...pending.values()]
    const ready = waiting.find(c => referencedSlugs(c).every(s => s === c.slug || !pending.has(s))) ?? waiting[0]
    if (ready === undefined) break
    ordered.push(ready)
    pending.delete(ready.slug)
  }
  return ordered
}

function addColumnStatements (slug: string, added: readonly ColumnEntry[]): string[] {
  const statements: string[] = []
  for (const e of added) {
    if (e.def.includes('NOT NULL') && !e.def.includes('DEFAULT')) {
      statements.push(`-- Fails if "${slug}" already has rows: "${e.name}" is NOT NULL with no default. Fill it or add a default first.`)
    }
    statements.push(`ALTER TABLE "${slug}" ADD COLUMN IF NOT EXISTS ${e.def};`)
  }
  return statements
}

function addedFieldStatements (collection: CollectionConfig, addedFields: readonly FieldConfig[]): Result<string[], CmsError> {
  const statements: string[] = []
  const fkResult = buildForeignKeys(addedFields)
  if (fkResult.isErr()) return err(fkResult.error)
  for (const fk of fkResult.value) {
    statements.push(`ALTER TABLE "${collection.slug}" ADD ${fk.trim()};`)
  }
  const indexResult = buildIndexStatements({ ...collection, fields: addedFields })
  if (indexResult.isErr()) return err(indexResult.error)
  return ok([...statements, ...indexResult.value])
}

// Any CHECK on the column alone compares it as text and would stop ALTER ... TYPE JSONB,
// so a select's checks are dropped first (each one named in a NOTICE) and its option
// check comes back in its JSONB form once every value sits under the default locale.
function dropColumnChecksStatement (slug: string, name: string): string {
  return [
    'DO $$ DECLARE c record; BEGIN',
    `  FOR c IN SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = '"${slug}"'::regclass AND contype = 'c'`,
    `    AND conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = '"${slug}"'::regclass AND attname = '${name}')] LOOP`,
    `    RAISE NOTICE 'dropping % on ${slug}.${name}: %', c.conname, c.def;`,
    `    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', '${slug}', c.conname);`,
    '  END LOOP;',
    'END $$;'
  ].join('\n')
}

function localizeStatements (slug: string, f: FieldConfig, locale: string): string[] {
  const name = f.name
  const alter = `ALTER TABLE "${slug}" ALTER COLUMN "${name}" TYPE JSONB USING CASE WHEN "${name}" IS NULL THEN NULL ELSE jsonb_build_object('${locale}', "${name}") END;`
  const check = getSelectCheck(f, true)
  if (!check) return [alter]
  const comment = `-- ${slug}.${name} becomes JSONB: this drops every CHECK on ${slug}.${name} alone and adds back only its option check.`
  return [comment, dropColumnChecksStatement(slug, name), alter, `ALTER TABLE "${slug}" ADD ${check};`]
}

// `valence migrate` discards NOTICEs, so the DO block's report of each dropped check
// reaches nobody. The plan says it up front instead, with the one way the step can fail.
function localizeSelectNote (slug: string, name: string): string {
  return `${slug}.${name} becomes JSONB: the migration drops every CHECK on ${slug}.${name} alone and adds back only its option check, so a check added by hand to that column is gone afterwards. ` +
    'If the options changed since the column was created, a row holding a value that is no longer an option makes the migration fail and roll back; fix those rows first.'
}

function tableNotes (slug: string, entries: readonly ColumnEntry[], columns: ReadonlyMap<string, string>): string[] {
  const notes: string[] = []
  const expected = new Map(entries.map(e => [e.name, e.def]))
  for (const [name, type] of columns) {
    const def = expected.get(name)
    if (def === undefined) {
      notes.push(`${slug}.${name} is in the database but not in the config; migrations never drop columns.`)
    } else if (type.toLowerCase() === 'jsonb' && !def.startsWith(`"${name}" JSONB`)) {
      notes.push(`${slug}.${name} is JSONB in the database but the config makes it ${def.slice(name.length + 3).split(' ')[0] ?? ''}; it was left as it is.`)
    }
  }
  return notes
}

function syncTable (collection: CollectionConfig, columns: ReadonlyMap<string, string>, locale: string | undefined): Result<TableSync, CmsError> {
  const slug = collection.slug
  const entriesResult = buildColumnEntries(collection, locale !== undefined)
  if (entriesResult.isErr()) return err(entriesResult.error)
  const entries = entriesResult.value
  const added = entries.filter(e => !columns.has(e.name))
  const addedNames = new Set(added.map(e => e.name))
  const fields = flattenFields(collection.fields)

  const fieldResult = addedFieldStatements(collection, fields.filter(f => addedNames.has(f.name)))
  if (fieldResult.isErr()) return err(fieldResult.error)

  const toLocalize = locale === undefined
    ? []
    : fields.filter(f => f.localized === true && columns.has(f.name) && columns.get(f.name)?.toLowerCase() !== 'jsonb')
  const localized = toLocalize.flatMap(f => localizeStatements(slug, f, locale ?? ''))

  const changed = new Set([...addedNames, ...toLocalize.map(f => f.name)])
  const searchTouched = changed.has('search_vector') || getSearchableFields(collection).some(f => changed.has(f.name))
  const search = searchTouched
    ? [...buildSearchStatements(collection, locale !== undefined, true), '', `UPDATE "${slug}" SET "search_vector" = NULL;`]
    : []

  const statements = [...addColumnStatements(slug, added), ...fieldResult.value, ...localized, ...search]
  const selectNotes = toLocalize.filter(f => getSelectCheck(f, true) !== '').map(f => localizeSelectNote(slug, f.name))
  return ok({ statements, notes: [...selectNotes, ...tableNotes(slug, entries, columns)] })
}

/**
 * The migration that brings a database up to a set of collections: creates
 * missing tables, adds missing columns, and when `defaultLocale` is set turns
 * localized fields' columns into JSONB, keeping each existing value under the
 * default locale. It never drops or retypes anything else; such differences
 * come back as notes.
 */
export function generateSchemaSyncSql (
  collections: readonly CollectionConfig[],
  existing: ExistingTables,
  options: SchemaSyncOptions = {}
): Result<SchemaSyncPlan, CmsError> {
  const locale = options.defaultLocale
  if (locale !== undefined && !LOCALE_TAG.test(locale)) {
    return err({ code: CmsErrorCode.INVALID_INPUT, message: `Invalid default locale: ${locale}` })
  }
  const prepared = collections.map(c => injectMediaFields(injectAuthFields(c)))
  const badSlug = prepared.map(c => checkIdentifier(c.slug)).find(e => e !== null)
  if (badSlug) return err(badSlug)

  const parts: string[] = []
  for (const c of orderByReferences(prepared.filter(c => !existing.has(c.slug)))) {
    const sql = generateCreateTableSql(c, locale !== undefined)
    if (sql.startsWith('-- ERROR: ')) return err({ code: CmsErrorCode.INVALID_INPUT, message: sql.slice('-- ERROR: '.length) })
    parts.push(sql)
  }

  const notes: string[] = []
  for (const c of prepared) {
    const columns = existing.get(c.slug)
    if (columns === undefined) continue
    const result = syncTable(c, columns, locale)
    if (result.isErr()) return err(result.error)
    if (result.value.statements.length > 0) parts.push(result.value.statements.join('\n'))
    notes.push(...result.value.notes)
  }

  return ok({ sql: parts.join('\n\n'), notes })
}
