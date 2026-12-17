import { describe, it, expect } from 'vitest'
import { nestedDocsPlugin } from '../nested-docs-plugin.js'
import type { CmsConfig } from '@valencets/cms'
import type { RelationFieldConfig, JsonFieldConfig, DocumentRow, HookArgs, HookData, HookDb, HookValue } from '@valencets/cms'
import { okAsync, errAsync } from '@valencets/resultkit'

const makeConfig = (collections: CmsConfig['collections']): CmsConfig => ({
  db: {} as CmsConfig['db'],
  secret: 'test-secret',
  collections
})

type Row = { readonly id: string, readonly [key: string]: HookValue }
type BreadcrumbList = Array<{ id: string, label: string }>

interface FakeDb extends HookDb {
  readonly rows: Map<string, Row>
  readonly locks: string[]
}

function fakeDb (seed: readonly Row[], opts: { failReads?: boolean } = {}): FakeDb {
  const rows = new Map(seed.map(r => [r.id, r]))
  const readError = { code: 'INTERNAL' as const, message: 'read failed' }
  const locks: string[] = []
  return {
    rows,
    locks,
    lock: (collection) => {
      locks.push(collection)
      return okAsync(undefined)
    },
    findByID: (_collection, id) => opts.failReads === true
      ? errAsync(readError)
      : okAsync((rows.get(id) ?? null) as DocumentRow | null),
    find: (_collection, where) => okAsync([...rows.values()]
      .filter(r => Object.entries(where).every(([k, v]) => r[k] === v)) as DocumentRow[]),
    update: (_collection, id, data) => {
      const next = { ...rows.get(id), ...data, id }
      rows.set(id, next)
      return okAsync(next as DocumentRow)
    }
  }
}

interface RunOpts { labelField?: string, breadcrumbField?: string, defaultLocale?: string }

async function runHook (db: FakeDb, id: string, runOpts: RunOpts = {}): Promise<HookData | undefined> {
  const { defaultLocale, ...opts } = runOpts
  const base = makeConfig([{ slug: 'pages', timestamps: true, fields: [{ type: 'text', name: 'title' }] }])
  const config: CmsConfig = defaultLocale === undefined
    ? base
    : { ...base, localization: { defaultLocale, locales: [{ code: 'en', label: 'English' }, { code: 'es', label: 'Español' }] } }
  const result = nestedDocsPlugin({ collections: ['pages'], ...opts })(config)
  const hook = result.collections[0]?.hooks?.afterChange?.[0]
  const row = db.rows.get(id)
  if (hook === undefined || row === undefined) return undefined
  return hook({ data: row, id, collection: 'pages', db })
}

describe('nestedDocsPlugin', () => {
  describe('field injection', () => {
    it('injects a parent relation field into targeted collections', () => {
      const config = makeConfig([
        { slug: 'pages', timestamps: true, fields: [{ type: 'text', name: 'title' }] }
      ])
      const result = nestedDocsPlugin({ collections: ['pages'] })(config)
      const pages = result.collections.find(c => c.slug === 'pages')
      const parentField = pages?.fields.find(f => f.name === 'parent')
      expect(parentField).toBeDefined()
      expect(parentField?.type).toBe('relation')
    })

    it('parent field uses self-referencing relationTo (collection slug)', () => {
      const config = makeConfig([
        { slug: 'pages', timestamps: true, fields: [{ type: 'text', name: 'title' }] }
      ])
      const result = nestedDocsPlugin({ collections: ['pages'] })(config)
      const pages = result.collections.find(c => c.slug === 'pages')
      const parentField = pages?.fields.find(f => f.name === 'parent') as RelationFieldConfig | undefined
      expect(parentField?.relationTo).toBe('pages')
    })

    it('uses custom parentField name when provided', () => {
      const config = makeConfig([
        { slug: 'pages', timestamps: true, fields: [{ type: 'text', name: 'title' }] }
      ])
      const result = nestedDocsPlugin({ collections: ['pages'], parentField: 'parentPage' })(config)
      const pages = result.collections.find(c => c.slug === 'pages')
      const parentField = pages?.fields.find(f => f.name === 'parentPage')
      expect(parentField).toBeDefined()
      expect(parentField?.type).toBe('relation')
    })

    it('injects a breadcrumbs JSON field into targeted collections', () => {
      const config = makeConfig([
        { slug: 'pages', timestamps: true, fields: [{ type: 'text', name: 'title' }] }
      ])
      const result = nestedDocsPlugin({ collections: ['pages'] })(config)
      const pages = result.collections.find(c => c.slug === 'pages')
      const breadcrumbsField = pages?.fields.find(f => f.name === 'breadcrumbs')
      expect(breadcrumbsField).toBeDefined()
      expect(breadcrumbsField?.type).toBe('json')
    })

    it('uses custom breadcrumbField name when provided', () => {
      const config = makeConfig([
        { slug: 'pages', timestamps: true, fields: [{ type: 'text', name: 'title' }] }
      ])
      const result = nestedDocsPlugin({ collections: ['pages'], breadcrumbField: 'trail' })(config)
      const pages = result.collections.find(c => c.slug === 'pages')
      const trailField = pages?.fields.find(f => f.name === 'trail') as JsonFieldConfig | undefined
      expect(trailField).toBeDefined()
      expect(trailField?.type).toBe('json')
    })
  })

  describe('collection filtering', () => {
    it('only injects into specified collections', () => {
      const config = makeConfig([
        { slug: 'pages', timestamps: true, fields: [{ type: 'text', name: 'title' }] },
        { slug: 'posts', timestamps: true, fields: [{ type: 'text', name: 'title' }] }
      ])
      const result = nestedDocsPlugin({ collections: ['pages'] })(config)
      const pagesParent = result.collections.find(c => c.slug === 'pages')?.fields.find(f => f.name === 'parent')
      const postsParent = result.collections.find(c => c.slug === 'posts')?.fields.find(f => f.name === 'parent')
      expect(pagesParent).toBeDefined()
      expect(postsParent).toBeUndefined()
    })

    it('does not modify non-targeted collections', () => {
      const config = makeConfig([
        { slug: 'pages', timestamps: true, fields: [] },
        { slug: 'posts', timestamps: true, fields: [] }
      ])
      const originalPosts = config.collections.find(c => c.slug === 'posts')
      const result = nestedDocsPlugin({ collections: ['pages'] })(config)
      const updatedPosts = result.collections.find(c => c.slug === 'posts')
      expect(updatedPosts).toBe(originalPosts)
    })
  })

  describe('afterChange hook for breadcrumbs', () => {
    it('adds afterChange hook to targeted collections', () => {
      const config = makeConfig([
        { slug: 'pages', timestamps: true, fields: [{ type: 'text', name: 'title' }] }
      ])
      const result = nestedDocsPlugin({ collections: ['pages'] })(config)
      const pages = result.collections.find(c => c.slug === 'pages')
      expect(pages?.hooks?.afterChange).toBeDefined()
      expect(pages?.hooks?.afterChange?.length).toBeGreaterThan(0)
    })

    it('preserves existing afterChange hooks', () => {
      const existingHook = async ({ data }: HookArgs) => ({ ...data, processed: true })
      const config = makeConfig([
        {
          slug: 'pages',
          timestamps: true,
          fields: [{ type: 'text', name: 'title' }],
          hooks: { afterChange: [existingHook] }
        }
      ])
      const result = nestedDocsPlugin({ collections: ['pages'] })(config)
      const pages = result.collections.find(c => c.slug === 'pages')
      expect(pages?.hooks?.afterChange?.length).toBeGreaterThanOrEqual(2)
    })

    it('stores [self] as the trail of a page without a parent', async () => {
      const db = fakeDb([{ id: 'a', title: 'Home', parent: null }])
      const out = await runHook(db, 'a')
      expect(db.rows.get('a')?.breadcrumbs).toEqual([{ id: 'a', label: 'Home' }])
      expect(out?.breadcrumbs).toEqual([{ id: 'a', label: 'Home' }])
    })

    it('stores the whole chain of ancestors, root first', async () => {
      const db = fakeDb([
        { id: 'a', title: 'Home', parent: null },
        { id: 'b', title: 'Docs', parent: 'a' },
        { id: 'c', title: 'Install', parent: 'b' }
      ])
      await runHook(db, 'c')
      expect(db.rows.get('c')?.breadcrumbs).toEqual([
        { id: 'a', label: 'Home' },
        { id: 'b', label: 'Docs' },
        { id: 'c', label: 'Install' }
      ])
    })

    it('rewrites the trails of every descendant when a page is renamed or moved', async () => {
      const db = fakeDb([
        { id: 'a', title: 'Home', parent: null },
        { id: 'b', title: 'Guide', parent: 'a', breadcrumbs: [{ id: 'a', label: 'Home' }, { id: 'b', label: 'Docs' }] },
        { id: 'c', title: 'Install', parent: 'b', breadcrumbs: [{ id: 'a', label: 'Home' }, { id: 'b', label: 'Docs' }, { id: 'c', label: 'Install' }] }
      ])
      await runHook(db, 'b')
      expect(db.rows.get('c')?.breadcrumbs).toEqual([
        { id: 'a', label: 'Home' },
        { id: 'b', label: 'Guide' },
        { id: 'c', label: 'Install' }
      ])
    })

    it('fails the write when the parent chain loops back to the page', async () => {
      const db = fakeDb([
        { id: 'a', title: 'A', parent: 'b' },
        { id: 'b', title: 'B', parent: 'a' }
      ])
      await expect(runHook(db, 'a')).rejects.toThrow(/loop/)
    })

    it('says a chain deeper than 100 levels is too deep, not a loop', async () => {
      const chain: Row[] = Array.from({ length: 102 }, (_, i) => ({ id: `p${i}`, title: `P${i}`, parent: i === 0 ? null : `p${i - 1}` }))
      await expect(runHook(fakeDb(chain), 'p101')).rejects.toThrow(/deeper than 100/)
      // p100 alone: with p101 below it, saving p100 for the first time would put p101 past the limit
      await expect(runHook(fakeDb(chain.slice(0, 101)), 'p100')).resolves.toBeDefined()
    })

    it('still renames a page in a tree that is already too deep below it, since the rename deepens nothing', async () => {
      const chain: Row[] = []
      for (let i = 0; i < 103; i++) {
        const above = chain[i - 1]?.breadcrumbs as BreadcrumbList | undefined
        chain.push({ id: `p${i}`, title: `P${i}`, parent: i === 0 ? null : `p${i - 1}`, breadcrumbs: [...(above ?? []), { id: `p${i}`, label: `P${i}` }] })
      }
      const db = fakeDb(chain)
      db.rows.set('p50', { ...chain[50]!, title: 'Renamed' })
      await expect(runHook(db, 'p50')).resolves.toBeDefined()
      expect((db.rows.get('p102')?.breadcrumbs as BreadcrumbList)[50]).toEqual({ id: 'p50', label: 'Renamed' })
    })

    it('refuses a move that would put a page below it deeper than 100 levels, naming that page', async () => {
      // a59 has 59 ancestors, so b0 under it has 60 and b41 would have 101
      const a: Row[] = Array.from({ length: 60 }, (_, i) => ({ id: `a${i}`, title: `A${i}`, parent: i === 0 ? null : `a${i - 1}` }))
      const b: Row[] = Array.from({ length: 42 }, (_, i) => ({ id: `b${i}`, title: `B${i}`, parent: i === 0 ? 'a59' : `b${i - 1}` }))
      const db = fakeDb([...a, ...b])
      await expect(runHook(db, 'b0')).rejects.toThrow(/pages b0: moving it would put b41 deeper than 100 levels/)
    })

    it('refuses that move even when the moved page arrives with a long trail of its own, as a Local API caller can send', async () => {
      // The page's own data is the caller's: a 150-entry trail must not pass the move off as a rename
      const a: Row[] = Array.from({ length: 60 }, (_, i) => ({ id: `a${i}`, title: `A${i}`, parent: i === 0 ? null : `a${i - 1}` }))
      const b: Row[] = Array.from({ length: 42 }, (_, i) => ({ id: `b${i}`, title: `B${i}`, parent: i === 0 ? 'a59' : `b${i - 1}` }))
      const sent = Array.from({ length: 150 }, (_, i) => ({ id: `x${i}`, label: `X${i}` }))
      const db = fakeDb([...a, { ...b[0]!, breadcrumbs: sent }, ...b.slice(1)])
      await expect(runHook(db, 'b0')).rejects.toThrow(/pages b0: moving it would put b41 deeper than 100 levels/)
    })

    it('refuses that move when a page below holds an old trail it did not get from this hook', async () => {
      // Rows written before the hook owned the trail may hold any caller's trail: its length is no
      // evidence that the tree was already this deep
      const a: Row[] = Array.from({ length: 60 }, (_, i) => ({ id: `a${i}`, title: `A${i}`, parent: i === 0 ? null : `a${i - 1}` }))
      const b: Row[] = Array.from({ length: 42 }, (_, i) => ({ id: `b${i}`, title: `B${i}`, parent: i === 0 ? 'a59' : `b${i - 1}` }))
      const junk = Array.from({ length: 150 }, (_, i) => ({ id: `x${i}`, label: `X${i}` }))
      const endsWithSelf = [...junk, { id: 'b41', label: 'B41' }]
      for (const stale of [junk, endsWithSelf, 'not a trail']) {
        const db = fakeDb([...a, ...b.slice(0, 41), { ...b[41]!, breadcrumbs: stale }])
        await expect(runHook(db, 'b0')).rejects.toThrow(/pages b0: moving it would put b41 deeper than 100 levels/)
      }
    })

    it('allows a move that puts the deepest page below it exactly 100 levels down', async () => {
      const a: Row[] = Array.from({ length: 60 }, (_, i) => ({ id: `a${i}`, title: `A${i}`, parent: i === 0 ? null : `a${i - 1}` }))
      const b: Row[] = Array.from({ length: 41 }, (_, i) => ({ id: `b${i}`, title: `B${i}`, parent: i === 0 ? 'a59' : `b${i - 1}` }))
      const db = fakeDb([...a, ...b])
      await expect(runHook(db, 'b0')).resolves.toBeDefined()
      expect(db.rows.get('b40')?.breadcrumbs).toHaveLength(101)
      await expect(runHook(db, 'b40')).resolves.toBeUndefined()
    })

    it('locks the collection before it reads the chain, in beforeChange and afterChange', async () => {
      const config = makeConfig([{ slug: 'pages', timestamps: true, fields: [{ type: 'text', name: 'title' }] }])
      const pages = nestedDocsPlugin({ collections: ['pages'] })(config).collections[0]
      const before = pages?.hooks?.beforeChange?.[0]
      const db = fakeDb([{ id: 'a', title: 'A', parent: null }])
      expect(before).toBeDefined()
      await before?.({ data: { title: 'A' }, collection: 'pages', db })
      expect(db.locks).toEqual(['pages'])
      await runHook(db, 'a')
      expect(db.locks).toEqual(['pages', 'pages'])
    })

    it('takes the lock before the user\'s beforeChange hooks, so a hook that writes cannot deadlock a tree write', async () => {
      const order: string[] = []
      const userHook = async (args: HookArgs): Promise<HookData | undefined> => {
        order.push('user hook')
        await args.db?.update('pages', 'a', { title: 'touched' })
        return undefined
      }
      const config = makeConfig([{ slug: 'pages', timestamps: true, fields: [{ type: 'text', name: 'title' }], hooks: { beforeChange: [userHook] } }])
      const pages = nestedDocsPlugin({ collections: ['pages'] })(config).collections[0]
      const db = fakeDb([{ id: 'a', title: 'A', parent: null }])
      const tracked: HookDb = { ...db, lock: (collection) => { order.push('lock'); return db.lock(collection) } }
      const hooks = pages?.hooks?.beforeChange ?? []
      expect(hooks).toHaveLength(2)
      for (const hook of hooks) await hook({ data: { title: 'A' }, collection: 'pages', db: tracked })
      expect(order).toEqual(['lock', 'user hook'])
    })

    it('drops a trail the caller sends before the write, so the stored trail stays the plugin\'s own', async () => {
      const config = makeConfig([{ slug: 'pages', timestamps: true, fields: [{ type: 'text', name: 'title' }] }])
      const pages = nestedDocsPlugin({ collections: ['pages'], breadcrumbField: 'trail' })(config).collections[0]
      const before = pages?.hooks?.beforeChange?.[0]
      const db = fakeDb([])
      const out = await before?.({ data: { title: 'A', parent: 'p', trail: [{ id: 'x', label: 'X' }] }, collection: 'pages', db })
      expect(out).toEqual({ title: 'A', parent: 'p' })
    })

    it('labels a localized title in the default locale when it has one', async () => {
      const db = fakeDb([
        { id: 'a', title: { en: 'Home', es: 'Inicio' }, parent: null },
        { id: 'b', title: { en: 'Docs' }, parent: 'a' }
      ])
      await runHook(db, 'b', { defaultLocale: 'es' })
      expect(db.rows.get('b')?.breadcrumbs).toEqual([{ id: 'a', label: 'Inicio' }, { id: 'b', label: 'Docs' }])
    })

    it('fails the write when a read fails', async () => {
      const db = fakeDb([{ id: 'b', title: 'B', parent: 'a' }], { failReads: true })
      await expect(runHook(db, 'b')).rejects.toThrow(/read failed/)
    })

    it('uses the labelField option and the first text of a localized label', async () => {
      const db = fakeDb([
        { id: 'a', name: { en: 'Home', es: 'Inicio' }, parent: null },
        { id: 'b', name: 'Docs', parent: 'a' }
      ])
      await runHook(db, 'b', { labelField: 'name', breadcrumbField: 'trail' })
      expect(db.rows.get('b')?.trail).toEqual([{ id: 'a', label: 'Home' }, { id: 'b', label: 'Docs' }])
    })

    it('uses an empty label when the label is null', async () => {
      const db = fakeDb([{ id: 'a', title: null, parent: null }])
      await runHook(db, 'a')
      expect(db.rows.get('a')?.breadcrumbs).toEqual([{ id: 'a', label: '' }])
    })

    it('passes the data through when there is no db handle', async () => {
      const result = nestedDocsPlugin({ collections: ['pages'] })(makeConfig([
        { slug: 'pages', timestamps: true, fields: [{ type: 'text', name: 'title' }] }
      ]))
      const hook = result.collections[0]?.hooks?.afterChange?.[0]
      const out = await hook?.({ data: { id: 'a', title: 'x' }, id: 'a', collection: 'pages' })
      expect(out).toBeUndefined()
    })
  })

  describe('idempotency', () => {
    it('does not inject parent/breadcrumbs fields twice when plugin is applied twice', () => {
      const config = makeConfig([
        { slug: 'pages', timestamps: true, fields: [{ type: 'text', name: 'title' }] }
      ])
      const plugin = nestedDocsPlugin({ collections: ['pages'] })
      const once = plugin(config)
      const twice = plugin(once)
      const pages = twice.collections.find(c => c.slug === 'pages')
      const parentFields = pages?.fields.filter(f => f.name === 'parent')
      const breadcrumbFields = pages?.fields.filter(f => f.name === 'breadcrumbs')
      expect(parentFields?.length).toBe(1)
      expect(breadcrumbFields?.length).toBe(1)
    })

    it('does not add duplicate afterChange hooks when plugin is applied twice', () => {
      const config = makeConfig([
        { slug: 'pages', timestamps: true, fields: [{ type: 'text', name: 'title' }] }
      ])
      const plugin = nestedDocsPlugin({ collections: ['pages'] })
      const once = plugin(config)
      const twice = plugin(once)
      const pages = twice.collections.find(c => c.slug === 'pages')
      expect(pages?.hooks?.afterChange?.length).toBe(1)
    })
  })

  describe('backward compatibility', () => {
    it('preserves existing fields', () => {
      const config = makeConfig([
        { slug: 'pages', timestamps: true, fields: [{ type: 'text', name: 'title' }, { type: 'textarea', name: 'body' }] }
      ])
      const result = nestedDocsPlugin({ collections: ['pages'] })(config)
      const pages = result.collections.find(c => c.slug === 'pages')
      expect(pages?.fields.find(f => f.name === 'title')).toBeDefined()
      expect(pages?.fields.find(f => f.name === 'body')).toBeDefined()
    })
  })
})
