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
  /** The config's default locale: a localized label is read in it first. */
  readonly defaultLocale: string | null
}

type Step = { readonly ok: true } | { readonly ok: false, readonly message: string }
type Trail = { readonly ok: true, readonly crumbs: readonly BreadcrumbEntry[] } | { readonly ok: false, readonly message: string }

type Row = { readonly [key: string]: HookValue }

// Deeper than any real site tree; stops a broken chain from walking forever
const MAX_DEPTH = 100
// Most pages one move or rename may rewrite below it, all in the write's transaction
const MAX_DESCENDANTS = MAX_DEPTH * MAX_DEPTH

function labelOf (row: Row, names: FieldNames): string {
  const raw = row[names.label]
  if (typeof raw === 'string') return raw
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
  // A localized label is a JSONB object of locale to text: the default locale's text, else the
  // first text it holds (JSONB orders keys by length, then bytes)
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const preferred = names.defaultLocale === null ? undefined : (raw as Row)[names.defaultLocale]
    if (typeof preferred === 'string') return preferred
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

function tooDeepError (slug: string, id: string): { readonly ok: false, readonly message: string } {
  return { ok: false, message: `${slug} ${id}: its parent chain is deeper than ${MAX_DEPTH} levels` }
}

function tooManyError (slug: string, id: string): { readonly ok: false, readonly message: string } {
  return { ok: false, message: `${slug} ${id}: more than ${MAX_DESCENDANTS} pages below it would need new breadcrumbs` }
}

/** The ancestors of a row, root first, read live so labels and moves are always current. */
async function ancestorsOf (db: HookDb, slug: string, row: Row, selfId: string, names: FieldNames): Promise<Trail> {
  const chain: BreadcrumbEntry[] = []
  const seen = new Set([selfId])
  let parentId = parentIdOf(row, names.parent)
  while (parentId !== null) {
    if (seen.has(parentId)) return loopError(slug, selfId)
    if (chain.length >= MAX_DEPTH) return tooDeepError(slug, selfId)
    seen.add(parentId)
    const found = await db.findByID(slug, parentId)
    if (found.isErr()) return { ok: false, message: found.error.message }
    // A parent that is gone (soft-deleted) ends the trail
    if (found.value === null) break
    chain.unshift({ id: parentId, label: labelOf(found.value, names) })
    parentId = parentIdOf(found.value, names.parent)
  }
  return { ok: true, crumbs: chain }
}

function tooDeepBelowError (slug: string, id: string, deepId: string): { readonly ok: false, readonly message: string } {
  return { ok: false, message: `${slug} ${id}: moving it would put ${deepId} deeper than ${MAX_DEPTH} levels` }
}

/** What one rewrite carries down the tree: the page whose save started it, and every page seen. */
interface Rewrite {
  readonly db: HookDb
  readonly slug: string
  readonly names: FieldNames
  readonly rootId: string
  readonly seen: Set<string>
}

function isCrumb (entry: unknown): entry is BreadcrumbEntry {
  if (entry === null || typeof entry !== 'object') return false
  const { id, label } = entry as { readonly id?: unknown, readonly label?: unknown }
  return typeof id === 'string' && typeof label === 'string'
}

/**
 * Whether a stored trail is one this hook wrote for the page: a list of crumbs that ends with the
 * same path from the saved page down to it as the new trail (a move or rename leaves that path's
 * ids alone). Rows saved before the hook owned the trail may hold any caller's list.
 */
function isOwnTrail (before: unknown, trail: readonly BreadcrumbEntry[], rootId: string): before is readonly BreadcrumbEntry[] {
  if (!Array.isArray(before) || !before.every(isCrumb)) return false
  const path = trail.slice(trail.findIndex(c => c.id === rootId))
  if (before.length < path.length) return false
  const tail = before.slice(before.length - path.length)
  return tail.every((c, i) => c.id === path[i]?.id)
}

/**
 * Whether a page below may not take its new trail: more ancestors than a save accepts, and longer
 * than the trail it has stored. Judged from that page's own stored row, which only this hook
 * writes, not from the saved page's data, which the caller sends; a stored trail that is not the
 * hook's own counts for nothing. A rename keeps every length, so a tree already past the limit
 * (from before this check) still takes it.
 */
function deepensPastLimit (child: Row, trail: readonly BreadcrumbEntry[], names: FieldNames, rootId: string): boolean {
  if (trail.length <= MAX_DEPTH + 1) return false
  const before = child[names.breadcrumbs]
  return !isOwnTrail(before, trail, rootId) || trail.length > before.length
}

/**
 * Rewrites the trail of every page below `parentId`, depth first. The walk already reads every
 * page below, so the depth check costs no query: a page that would get more ancestors than a save
 * accepts fails the move now, rolled back, instead of failing that page's next save.
 */
async function rewriteDescendants (run: Rewrite, parentId: string, parentTrail: readonly BreadcrumbEntry[]): Promise<Step> {
  const { db, slug, names, seen } = run
  const children = await db.find(slug, { [names.parent]: parentId })
  if (children.isErr()) return { ok: false, message: children.error.message }
  for (const child of children.value) {
    if (seen.has(child.id)) return loopError(slug, child.id)
    if (seen.size > MAX_DESCENDANTS) return tooManyError(slug, run.rootId)
    const trail = [...parentTrail, { id: child.id, label: labelOf(child, names) }]
    if (deepensPastLimit(child, trail, names, run.rootId)) return tooDeepBelowError(slug, run.rootId, child.id)
    seen.add(child.id)
    const written = await db.update(slug, child.id, { [names.breadcrumbs]: trail })
    if (written.isErr()) return { ok: false, message: written.error.message }
    const deeper = await rewriteDescendants(run, child.id, trail)
    if (!deeper.ok) return deeper
  }
  return { ok: true }
}

/**
 * Runs before the row is written. Under READ COMMITTED two moves at once (A under B, B under A)
 * would each read the other's old parent and both pass; the collection lock makes tree writes
 * take turns, so the second reads the first's committed move and is refused as a loop.
 *
 * It also drops a trail the caller sends. The trail is the plugin's to write: kept, it would be
 * stored, and a move sent with its own new trail would look unchanged after the write and leave
 * every page below it with the old one.
 */
function makeLockHook (slug: string, breadcrumbField: string) {
  return async (args: HookArgs): Promise<HookData | undefined> => {
    const { [breadcrumbField]: _sent, ...data } = args.data
    if (args.db === undefined) return data
    const locked = await args.db.lock(slug)
    if (locked.isErr()) return Promise.reject(new Error(locked.error.message))
    return data
  }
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
    // Again here, for a write path that ran no beforeChange; a lock already held is a no-op
    const locked = await db.lock(slug)
    if (locked.isErr()) return Promise.reject(new Error(locked.error.message))
    const above = await ancestorsOf(db, slug, args.data, id, names)
    if (!above.ok) return Promise.reject(new Error(above.message))
    const trail = [...above.crumbs, { id, label: labelOf(args.data, names) }]
    const stored = args.data[names.breadcrumbs]
    if (JSON.stringify(stored) === JSON.stringify(trail)) return undefined

    const written = await db.update(slug, id, { [names.breadcrumbs]: trail })
    if (written.isErr()) return Promise.reject(new Error(written.error.message))
    const below = await rewriteDescendants({ db, slug, names, rootId: id, seen: new Set([id]) }, id, trail)
    if (!below.ok) return Promise.reject(new Error(below.message))
    return { ...args.data, [names.breadcrumbs]: trail }
  }
}

function injectNestedDocFields (col: CollectionConfig, opts: NestedDocsPluginOptions, defaultLocale: string | null): CollectionConfig {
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
  const names = { parent: parentFieldName, breadcrumbs: breadcrumbFieldName, label: labelFieldName, defaultLocale }
  const afterChange = [...existingAfterChange, makeBreadcrumbHook(col.slug, names)]
  // The lock goes first: a user hook that writes a row through args.db and only then waited for
  // the tree lock would deadlock with a tree write that holds the lock and waits for that row
  const beforeChange = [makeLockHook(col.slug, breadcrumbFieldName), ...(col.hooks?.beforeChange ?? [])]

  return {
    ...col,
    fields: [...col.fields, parentRelationField, breadcrumbsJsonField],
    hooks: {
      ...col.hooks,
      beforeChange,
      afterChange
    }
  }
}

export function nestedDocsPlugin (opts: NestedDocsPluginOptions): (config: CmsConfig) => CmsConfig {
  return (config) => ({
    ...config,
    collections: config.collections.map(col => injectNestedDocFields(col, opts, config.localization?.defaultLocale ?? null))
  })
}
