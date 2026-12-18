import { describe, it, expect, vi } from 'vitest'
import type { HookArgs } from '../hooks/hook-types.js'
import { createLocalApi } from '../api/local-api.js'
import { createCollectionRegistry, createGlobalRegistry } from '../schema/registry.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'
import { makeMockPool } from './test-helpers.js'

function setupLocalizedApi () {
  const pool = makeMockPool([{ id: '1', title: '{"en":"Hello"}', slug: 'hello' }])
  const collections = createCollectionRegistry()
  collections.register(collection({
    slug: 'posts',
    fields: [
      field.text({ name: 'title', required: true, localized: true }),
      field.text({ name: 'body', localized: true }),
      field.text({ name: 'slug', required: true })
    ]
  }))
  const globals = createGlobalRegistry()
  const api = createLocalApi(pool, collections, globals, 'en')
  return { pool, api }
}

describe('local API locale support', () => {
  it('find with locale passes locale to query builder', async () => {
    const { pool, api } = setupLocalizedApi()
    await api.find({ collection: 'posts', locale: 'es' })
    const sql = (pool.sql as ReturnType<typeof import('vitest').vi.fn> & { unsafe: ReturnType<typeof import('vitest').vi.fn> }).unsafe.mock.calls[0]?.[0] ?? ''
    expect(sql).toContain('COALESCE')
    expect(sql).toContain("'es'")
  })

  it('find without locale does not use COALESCE', async () => {
    const { pool, api } = setupLocalizedApi()
    await api.find({ collection: 'posts' })
    const sql = (pool.sql as ReturnType<typeof import('vitest').vi.fn> & { unsafe: ReturnType<typeof import('vitest').vi.fn> }).unsafe.mock.calls[0]?.[0] ?? ''
    expect(sql).not.toContain('COALESCE')
  })

  it('create with locale wraps localized fields in a locale object for the JSONB column', async () => {
    const { pool, api } = setupLocalizedApi()
    await api.create({
      collection: 'posts',
      data: { title: 'Hello', slug: 'hello' },
      locale: 'en'
    })
    const calls = (pool.sql as ReturnType<typeof import('vitest').vi.fn> & { unsafe: ReturnType<typeof import('vitest').vi.fn> }).unsafe.mock.calls
    const params = calls[0]?.[1] ?? []
    // An object, which the driver serializes once; a JSON string was stored as a JSON string
    expect(params).toContainEqual({ en: 'Hello' })
  })

  it('create with locale does not wrap non-localized fields', async () => {
    const { pool, api } = setupLocalizedApi()
    await api.create({
      collection: 'posts',
      data: { title: 'Hello', slug: 'hello' },
      locale: 'en'
    })
    const calls = (pool.sql as ReturnType<typeof import('vitest').vi.fn> & { unsafe: ReturnType<typeof import('vitest').vi.fn> }).unsafe.mock.calls
    const params = calls[0]?.[1] ?? []
    expect(params).toContain('hello')
  })

  it('create without locale wraps localized fields in the default locale', async () => {
    // A bare value in the JSONB column read null in every locale
    const { pool, api } = setupLocalizedApi()
    await api.create({
      collection: 'posts',
      data: { title: 'Hello', slug: 'hello' }
    })
    const calls = (pool.sql as ReturnType<typeof import('vitest').vi.fn> & { unsafe: ReturnType<typeof import('vitest').vi.fn> }).unsafe.mock.calls
    const params = calls[0]?.[1] ?? []
    expect(params).toContainEqual({ en: 'Hello' })
    expect(params).toContain('hello')
  })

  it('create without locale keeps a value given per configured locale as it is', async () => {
    const pool = makeMockPool([{ id: '1' }])
    const collections = createCollectionRegistry()
    collections.register(collection({ slug: 'posts', fields: [field.text({ name: 'title', localized: true })] }))
    const api = createLocalApi(pool, collections, createGlobalRegistry(), 'en', { locales: ['en', 'es'] })
    await api.create({ collection: 'posts', data: { title: { en: 'Hello', es: 'Hola' } } })
    const unsafe = (pool.sql as ReturnType<typeof vi.fn> & { unsafe: ReturnType<typeof vi.fn> }).unsafe
    expect(unsafe.mock.calls[0]?.[1]).toContainEqual({ en: 'Hello', es: 'Hola' })
  })

  it('create without a default locale (no localization) wraps nothing', async () => {
    const pool = makeMockPool([{ id: '1' }])
    const collections = createCollectionRegistry()
    collections.register(collection({ slug: 'posts', fields: [field.text({ name: 'title', localized: true })] }))
    const api = createLocalApi(pool, collections, createGlobalRegistry())
    await api.create({ collection: 'posts', data: { title: 'Hello' } })
    const unsafe = (pool.sql as ReturnType<typeof vi.fn> & { unsafe: ReturnType<typeof vi.fn> }).unsafe
    expect(unsafe.mock.calls[0]?.[1]).toContain('Hello')
  })

  it('update with locale uses JSONB merge (does not overwrite other locales)', async () => {
    const { pool, api } = setupLocalizedApi()
    await api.update({
      collection: 'posts',
      id: '1',
      data: { title: 'Hola' },
      locale: 'es'
    })
    const calls = (pool.sql as ReturnType<typeof import('vitest').vi.fn> & { unsafe: ReturnType<typeof import('vitest').vi.fn> }).unsafe.mock.calls
    const lastCall = calls[calls.length - 1]
    const sql: string = lastCall?.[0] ?? ''
    const params = lastCall?.[1] ?? []
    // Should use COALESCE + jsonb merge, NOT JSON.stringify replacement
    expect(sql).toContain('COALESCE')
    expect(sql).toContain('jsonb_build_object')
    expect(sql).toContain("'es'")
    // The value goes as its own JSON text, not pre-wrapped in a locale object
    expect(params).toContain('"Hola"')
    // Should NOT contain a JSON-stringified wrapper like {"es":"Hola"}
    const hasJsonWrapped = params.some((p: string) => typeof p === 'string' && p.startsWith('{'))
    expect(hasJsonWrapped).toBe(false)
  })

  it('update without locale merges localized fields into the default locale', async () => {
    const { pool, api } = setupLocalizedApi()
    await api.update({
      collection: 'posts',
      id: '1',
      data: { title: 'Updated' }
    })
    const calls = (pool.sql as ReturnType<typeof import('vitest').vi.fn> & { unsafe: ReturnType<typeof import('vitest').vi.fn> }).unsafe.mock.calls
    const lastCall = calls[calls.length - 1]
    const sql: string = lastCall?.[0] ?? ''
    expect(sql).toContain("jsonb_build_object('en'")
    expect(lastCall?.[1]).toContain('"Updated"')
  })

  it('update without locale merges a value given per configured locale into the stored ones', async () => {
    const pool = makeMockPool([{ id: '1' }])
    const collections = createCollectionRegistry()
    collections.register(collection({ slug: 'posts', fields: [field.text({ name: 'title', localized: true })] }))
    const api = createLocalApi(pool, collections, createGlobalRegistry(), 'en', { locales: ['en', 'es'] })
    await api.update({ collection: 'posts', id: '1', data: { title: { es: 'Hola' } } })
    const unsafe = (pool.sql as ReturnType<typeof vi.fn> & { unsafe: ReturnType<typeof vi.fn> }).unsafe
    const update = unsafe.mock.calls.find((c: unknown[]) => String(c[0]).startsWith('UPDATE'))
    expect(String(update?.[0])).toContain('"title" = COALESCE("title", \'{}\'::jsonb) || $1::text::jsonb')
    expect(update?.[1]).toContain('{"es":"Hola"}')
  })

  it('update without a default locale (no localization) sets the column as given', async () => {
    const pool = makeMockPool([{ id: '1' }])
    const collections = createCollectionRegistry()
    collections.register(collection({ slug: 'posts', fields: [field.text({ name: 'title', localized: true })] }))
    const api = createLocalApi(pool, collections, createGlobalRegistry())
    await api.update({ collection: 'posts', id: '1', data: { title: 'Hello' } })
    const unsafe = (pool.sql as ReturnType<typeof vi.fn> & { unsafe: ReturnType<typeof vi.fn> }).unsafe
    const update = unsafe.mock.calls.find((c: unknown[]) => String(c[0]).startsWith('UPDATE'))
    expect(String(update?.[0])).not.toContain('jsonb')
  })

  it('update with locale passes non-localized fields as plain SET', async () => {
    const { pool, api } = setupLocalizedApi()
    await api.update({
      collection: 'posts',
      id: '1',
      data: { title: 'Hola', slug: 'hola' },
      locale: 'es'
    })
    const calls = (pool.sql as ReturnType<typeof import('vitest').vi.fn> & { unsafe: ReturnType<typeof import('vitest').vi.fn> }).unsafe.mock.calls
    const lastCall = calls[calls.length - 1]
    const sql: string = lastCall?.[0] ?? ''
    // slug is not localized, so should be plain SET
    expect(sql).toContain('"slug" = $')
    // title is localized, should use JSONB merge
    expect(sql).toContain('"title" = COALESCE')
  })

  it('update with locale runs the same hooks as any other update', async () => {
    // The admin saves every edit of a localized collection with a locale; skipping hooks there
    // would silently drop slug generators, publish hooks and field hooks.
    const calls: string[] = []
    const pool = makeMockPool([{ id: '1', title: '{"en":"Hello"}', slug: 'hello', _status: 'published' }])
    const collections = createCollectionRegistry()
    collections.register(collection({
      slug: 'posts',
      versions: { drafts: true },
      fields: [
        field.text({
          name: 'title',
          localized: true,
          hooks: { beforeChange: [vi.fn((args: { value: unknown }) => { calls.push('field-beforeChange'); return args.value })] }
        }),
        field.text({ name: 'slug' })
      ],
      hooks: {
        beforeValidate: [({ data }: HookArgs) => { calls.push('beforeValidate'); return { ...data, slug: 'from-hook' } }],
        beforePublish: [({ data }: HookArgs) => { calls.push('beforePublish'); return data }]
      }
    }))
    const api = createLocalApi(pool, collections, createGlobalRegistry(), 'en')

    const result = await api.update({ collection: 'posts', id: '1', data: { title: 'Hola' }, locale: 'es', publish: true })

    expect(result.isOk()).toBe(true)
    expect(calls).toEqual(['beforeValidate', 'field-beforeChange', 'beforePublish'])
    const unsafe = (pool.sql as ReturnType<typeof vi.fn> & { unsafe: ReturnType<typeof vi.fn> }).unsafe
    const update = unsafe.mock.calls.find((c: unknown[]) => String(c[0]).startsWith('UPDATE'))
    expect(String(update?.[0])).toContain("jsonb_build_object('es'")
    expect(update?.[1]).toContain('from-hook')
  })
})
