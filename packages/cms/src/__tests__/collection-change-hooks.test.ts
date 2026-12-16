import { describe, it, expect, vi } from 'vitest'
import { createLocalApi } from '../api/local-api.js'
import { createCollectionRegistry, createGlobalRegistry } from '../schema/registry.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'
import { makeMockPool } from './test-helpers.js'
import type { CollectionHooks, HookArgs, HookFunction } from '../hooks/hook-types.js'
import type { DbPool } from '@valencets/db'

interface Setup {
  readonly pool: DbPool
  readonly api: ReturnType<typeof createLocalApi>
  readonly calls: string[]
}

function tracer (calls: string[], name: string): HookFunction {
  return ({ data }: HookArgs) => { calls.push(name); return data }
}

function setup (hooksOrFn: CollectionHooks | ((calls: string[]) => CollectionHooks), opts: { versioned?: boolean, row?: Record<string, string> } = {}): Setup {
  const calls: string[] = []
  const hooks = typeof hooksOrFn === 'function' ? hooksOrFn(calls) : hooksOrFn
  const pool = makeMockPool([opts.row ?? { id: 'p1', title: 'Stored', slug: 'stored' }])
  const collections = createCollectionRegistry()
  collections.register(collection({
    slug: 'posts',
    ...(opts.versioned === true ? { versions: { drafts: true } } : {}),
    fields: [
      field.text({
        name: 'title',
        required: true,
        hooks: {
          beforeValidate: [tracer(calls, 'field.beforeValidate')],
          beforeChange: [tracer(calls, 'field.beforeChange')],
          afterChange: [tracer(calls, 'field.afterChange')]
        }
      }),
      field.slug({ name: 'slug', required: true })
    ],
    hooks
  }))
  return { pool, api: createLocalApi(pool, collections, createGlobalRegistry()), calls }
}

function tracedHooks (calls: string[]): CollectionHooks {
  return {
    beforeValidate: [tracer(calls, 'beforeValidate')],
    beforeChange: [tracer(calls, 'beforeChange')],
    afterChange: [tracer(calls, 'afterChange')]
  }
}

function writeParams (pool: DbPool, verb: 'INSERT' | 'UPDATE'): unknown[] {
  const unsafe = vi.mocked(pool.sql.unsafe)
  const call = unsafe.mock.calls.find(c => String(c[0]).startsWith(verb))
  return (call?.[1] as unknown[] | undefined) ?? []
}

const ORDER = [
  'field.beforeValidate', 'beforeValidate',
  'beforeChange', 'field.beforeChange',
  'field.afterChange', 'afterChange'
]

describe('collection beforeChange and afterChange, field beforeValidate', () => {
  it('create runs every write hook once, in order', async () => {
    const s = setup(tracedHooks)
    const result = await s.api.create({ collection: 'posts', data: { title: 'New', slug: 'new' } })
    expect(result.isOk()).toBe(true)
    expect(s.calls).toEqual(ORDER)
  })

  it('update runs every write hook once, in order', async () => {
    const order: string[] = []
    const hooks: CollectionHooks = {
      beforeValidate: [tracer(order, 'beforeValidate')],
      beforeChange: [tracer(order, 'beforeChange')],
      afterChange: [tracer(order, 'afterChange')]
    }
    const pool = makeMockPool([{ id: 'p1', title: 'T', slug: 't' }])
    const collections = createCollectionRegistry()
    collections.register(collection({
      slug: 'posts',
      fields: [
        field.text({
          name: 'title',
          hooks: {
            beforeValidate: [tracer(order, 'field.beforeValidate')],
            beforeChange: [tracer(order, 'field.beforeChange')],
            afterChange: [tracer(order, 'field.afterChange')]
          }
        })
      ],
      hooks
    }))
    const api = createLocalApi(pool, collections, createGlobalRegistry())
    const result = await api.update({ collection: 'posts', id: 'p1', data: { title: 'T' } })
    expect(result.isOk()).toBe(true)
    expect(order).toEqual(ORDER)
  })

  it('writes what collection beforeChange returns', async () => {
    const s = setup({ beforeChange: [({ data }) => ({ ...data, slug: 'from-hook' })] })
    await s.api.create({ collection: 'posts', data: { title: 'New', slug: 'new' } })
    expect(writeParams(s.pool, 'INSERT')).toContain('from-hook')
  })

  it('writes what field beforeValidate returns', async () => {
    const pool = makeMockPool([{ id: 'p1', title: 'x' }])
    const collections = createCollectionRegistry()
    collections.register(collection({
      slug: 'posts',
      fields: [field.text({ name: 'title', hooks: { beforeValidate: [({ data }) => ({ ...data, title: 'trimmed' })] } })]
    }))
    const api = createLocalApi(pool, collections, createGlobalRegistry())
    await api.update({ collection: 'posts', id: 'p1', data: { title: '  trimmed  ' } })
    expect(writeParams(pool, 'UPDATE')).toContain('trimmed')
  })

  it('returns what collection afterChange returns', async () => {
    const s = setup({ afterChange: [({ data }) => ({ ...data, extra: 'added' })] })
    const result = await s.api.create({ collection: 'posts', data: { title: 'New', slug: 'new' } })
    expect(result.isOk() ? result.value.extra : undefined).toBe('added')
  })

  it('a failing beforeChange stops the write', async () => {
    const s = setup({ beforeChange: [() => Promise.reject(new Error('no'))] })
    const result = await s.api.create({ collection: 'posts', data: { title: 'New', slug: 'new' } })
    expect(result.isErr()).toBe(true)
    expect(writeParams(s.pool, 'INSERT')).toEqual([])
  })

  it('publishing runs the change hooks around the publish hooks', async () => {
    const order: string[] = []
    const s = setup((calls) => ({
      beforeChange: [tracer(order, 'beforeChange'), tracer(calls, 'beforeChange')],
      afterChange: [tracer(order, 'afterChange')],
      beforePublish: [tracer(order, 'beforePublish')],
      afterPublish: [tracer(order, 'afterPublish')]
    }), { versioned: true })
    const result = await s.api.update({ collection: 'posts', id: 'p1', data: { title: 'T' }, publish: true })
    expect(result.isOk()).toBe(true)
    expect(order).toEqual(['beforeChange', 'beforePublish', 'afterPublish', 'afterChange'])
    expect(s.calls).toContain('field.afterChange')
  })

  it('gives beforeChange and afterChange a db handle for the write\'s transaction', async () => {
    const seen: string[] = []
    const probe: HookFunction = async (args) => {
      const db = args.db
      if (db === undefined) return undefined
      const found = await db.findByID('posts', 'p1')
      if (found.isOk() && found.value !== null) seen.push(String(found.value.title))
      return undefined
    }
    const s = setup({ beforeChange: [probe], afterChange: [probe] })
    await s.api.create({ collection: 'posts', data: { title: 'New', slug: 'new' } })
    expect(seen).toEqual(['Stored', 'Stored'])
    const begin = vi.mocked(s.pool.sql.begin)
    expect(begin).toHaveBeenCalledTimes(1)
  })

  it('lets hooks see and return structured values such as a group', async () => {
    const hook: HookFunction = ({ data }) => ({ ...data, seo: { metaTitle: 'From hook' } })
    const pool = makeMockPool([{ id: 'p1', title: 'x' }])
    const collections = createCollectionRegistry()
    collections.register(collection({
      slug: 'posts',
      fields: [
        field.text({ name: 'title' }),
        field.group({ name: 'seo', fields: [field.text({ name: 'metaTitle' })] })
      ],
      hooks: { beforeChange: [hook] }
    }))
    const api = createLocalApi(pool, collections, createGlobalRegistry())
    const result = await api.create({ collection: 'posts', data: { title: 'x' } })
    expect(result.isOk()).toBe(true)
    const params = writeParams(pool, 'INSERT')
    expect(JSON.stringify(params)).toContain('From hook')
  })
})
