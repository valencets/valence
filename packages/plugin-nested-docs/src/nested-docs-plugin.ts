import type { CmsConfig, CollectionConfig, HookArgs, HookData, HookDb, HookValue } from '@valencets/cms'

export interface NestedDocsPluginOptions {
  readonly collections: readonly string[]
  readonly parentField?: string | undefined
  readonly breadcrumbField?: string | undefined
  readonly labelField?: string | undefined
}

// A type, not an interface: interfaces get no implicit index signature, so they do not fit HookData
type BreadcrumbEntry = { readonly id: string, readonly label: string }

interface FieldNames {
  readonly parent: string
  readonly breadcrumbs: string
  readonly label: string
}

type Step = { readonly ok: true } | { readonly ok: false, readonly message: string }
type Trail = { readonly ok: true, readonly crumbs: readonly BreadcrumbEntry[] } | { readonly ok: false, readonly message: string }

type Row = { readonly [key: string]: HookValue }

// Deeper than any real site tree; stops a broken chain from walking forever
const MAX_DEPTH = 100

function labelOf (row: Row, labelField: string): string {
  const raw = row[labelField]
  if (typeof raw === 'string') return raw
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
  // A localized label is a JSONB object of locale to text; take the first text it holds
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const first = Object.values(raw).find(v => typeof v === 'string')
    return typeof first === 'string' ? first : ''
  }
  return ''
}

function parentIdOf (row: Row, parentField: string): string | null {
  const raw = row[parentField]
  return typeof raw === 'string' && raw !== '' ? raw : null
}

function loopError (slug: string, id: string): { readonly ok: false, readonly message: string } {
  return { ok: false, message: `${slug} ${id}: its parent chain loops back on itself` }
}

/** The ancestors of a row, root first, read live so labels and moves are always current. */
async function ancestorsOf (db: HookDb, slug: string, row: Row, selfId: string, names: FieldNames): Promise<Trail> {
  const chain: BreadcrumbEntry[] = []
  const seen = new Set([selfId])
  let parentId = parentIdOf(row, names.parent)
  while (parentId !== null) {
    if (seen.has(parentId) || chain.length >= MAX_DEPTH) return loopError(slug, selfId)
    seen.add(parentId)
    const found = await db.findByID(slug, parentId)
    if (found.isErr()) return { ok: false, message: found.error.message }
    // A parent that is gone (soft-deleted) ends the trail
    if (found.value === null) break
    chain.unshift({ id: parentId, label: labelOf(found.value, names.label) })
    parentId = parentIdOf(found.value, names.parent)
  }
  return { ok: true, crumbs: chain }
}

/** Rewrites the trail of every page below `parentId`, depth first. */
async function rewriteDescendants (
  db: HookDb,
  slug: string,
  parentId: string,
  parentTrail: readonly BreadcrumbEntry[],
  names: FieldNames,
  seen: Set<string>
): Promise<Step> {
  const children = await db.find(slug, { [names.parent]: parentId })
  if (children.isErr()) return { ok: false, message: children.error.message }
  for (const child of children.value) {
    if (seen.has(child.id) || seen.size >= MAX_DEPTH * MAX_DEPTH) return loopError(slug, child.id)
    seen.add(child.id)
    const trail = [...parentTrail, { id: child.id, label: labelOf(child, names.label) }]
    const written = await db.update(slug, child.id, { [names.breadcrumbs]: trail })
    if (written.isErr()) return { ok: false, message: written.error.message }
    const deeper = await rewriteDescendants(db, slug, child.id, trail, names, seen)
    if (!deeper.ok) return deeper
  }
  return { ok: true }
}

/**
 * Runs after the row is written, inside its transaction, so the new id is known and a failure
 * rolls the write back. Stores the row's own trail and, when it changed, the trails below it.
 */
function makeBreadcrumbHook (slug: string, names: FieldNames) {
  return async (args: HookArgs): Promise<HookData | undefined> => {
    const db = args.db
    const id = args.id
    if (db === undefined || id === undefined) return undefined
    const above = await ancestorsOf(db, slug, args.data, id, names)
    if (!above.ok) return Promise.reject(new Error(above.message))
    const trail = [...above.crumbs, { id, label: labelOf(args.data, names.label) }]
    if (JSON.stringify(args.data[names.breadcrumbs]) === JSON.stringify(trail)) return undefined

    const written = await db.update(slug, id, { [names.breadcrumbs]: trail })
    if (written.isErr()) return Promise.reject(new Error(written.error.message))
    const below = await rewriteDescendants(db, slug, id, trail, names, new Set([id]))
    if (!below.ok) return Promise.reject(new Error(below.message))
    return { ...args.data, [names.breadcrumbs]: trail }
  }
}

function injectNestedDocFields (col: CollectionConfig, opts: NestedDocsPluginOptions): CollectionConfig {
  if (!opts.collections.includes(col.slug)) return col

  const parentFieldName = opts.parentField ?? 'parent'
  const breadcrumbFieldName = opts.breadcrumbField ?? 'breadcrumbs'

  // Idempotency guard: skip if parent/breadcrumbs fields already injected
  if (col.fields.some(f => f.name === parentFieldName) || col.fields.some(f => f.name === breadcrumbFieldName)) {
    return col
  }

  const labelFieldName = opts.labelField ?? 'title'

  const parentRelationField = {
    type: 'relation' as const,
    name: parentFieldName,
    label: 'Parent',
    relationTo: col.slug
  }

  const breadcrumbsJsonField = {
    type: 'json' as const,
    name: breadcrumbFieldName,
    label: 'Breadcrumbs'
  }

  const existingAfterChange = col.hooks?.afterChange ?? []
  const breadcrumbHook = makeBreadcrumbHook(col.slug, { parent: parentFieldName, breadcrumbs: breadcrumbFieldName, label: labelFieldName })
  const afterChange = [...existingAfterChange, breadcrumbHook]

  return {
    ...col,
    fields: [...col.fields, parentRelationField, breadcrumbsJsonField],
    hooks: {
      ...col.hooks,
      afterChange
    }
  }
}

export function nestedDocsPlugin (opts: NestedDocsPluginOptions): (config: CmsConfig) => CmsConfig {
  return (config) => ({
    ...config,
    collections: config.collections.map(col => injectNestedDocFields(col, opts))
  })
}
