import { describe, it, expect, vi } from 'vitest'
import { graphql } from 'graphql'
import { okAsync } from '@valencets/resultkit'
import { generateGraphQLSchema } from '../schema-generator.js'
import type { CollectionConfig, LocalApi, LocalizationConfig } from '@valencets/cms'

// The list query took any `locale` string and the single-document query had no `locale`
// argument at all. An unknown locale must be refused the way REST refuses `?locale=xx`,
// both queries must read in the asked locale, and with no locale a localized collection
// reads in the default locale: a GraphQL String cannot carry the stored `{ en: ... }` object.

const posts: CollectionConfig = {
  slug: 'posts',
  timestamps: false,
  fields: [{ type: 'text', name: 'title', localized: true }]
}

const localization: LocalizationConfig = {
  defaultLocale: 'en',
  locales: [{ code: 'en', label: 'English' }, { code: 'es', label: 'Español' }]
}

interface MockApi {
  readonly find: ReturnType<typeof vi.fn>
  readonly findByID: ReturnType<typeof vi.fn>
}

function mockApi (): MockApi {
  return {
    find: vi.fn().mockReturnValue(okAsync([{ id: '1', title: 'Hola' }])),
    findByID: vi.fn().mockReturnValue(okAsync({ id: '1', title: 'Hola' }))
  }
}

async function run (api: MockApi, source: string, withLocales = true): Promise<{ data?: unknown, errors?: ReadonlyArray<{ message: string, extensions?: { code?: unknown } }> }> {
  const schema = generateGraphQLSchema([posts], api as object as LocalApi, withLocales ? { localization } : undefined)
  const result = await graphql({ schema, source })
  return { data: result.data ?? undefined, errors: result.errors?.map(e => ({ message: e.message, extensions: e.extensions })) }
}

describe('GraphQL locale argument', () => {
  it('gives the single-document query a locale argument and reads in it', async () => {
    const api = mockApi()
    const result = await run(api, '{ post(id: "1", locale: "es") { title } }')
    expect(result.errors).toBeUndefined()
    expect(api.findByID).toHaveBeenCalledWith(expect.objectContaining({ collection: 'posts', id: '1', locale: 'es' }))
  })

  it('refuses an unknown locale on the list query with a clear error, without reading', async () => {
    const api = mockApi()
    const result = await run(api, '{ posts(locale: "xx") { title } }')
    expect(result.errors?.[0]?.message).toBe('Invalid locale: xx')
    expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT')
    expect(api.find).not.toHaveBeenCalled()
  })

  it('refuses an unknown locale on the single-document query, without reading', async () => {
    const api = mockApi()
    const result = await run(api, '{ post(id: "1", locale: "xx") { title } }')
    expect(result.errors?.[0]?.message).toBe('Invalid locale: xx')
    expect(api.findByID).not.toHaveBeenCalled()
  })

  it('refuses an empty locale, as REST refuses `?locale=`', async () => {
    const api = mockApi()
    const result = await run(api, '{ posts(locale: "") { title } }')
    expect(result.errors?.[0]?.message).toBe('Invalid locale: ')
    expect(api.find).not.toHaveBeenCalled()
  })

  it('passes a configured locale through on the list query', async () => {
    const api = mockApi()
    const result = await run(api, '{ posts(locale: "es") { title } }')
    expect(result.errors).toBeUndefined()
    expect(api.find).toHaveBeenCalledWith(expect.objectContaining({ locale: 'es' }))
  })

  it('reads in the default locale when no locale is asked for', async () => {
    const api = mockApi()
    await run(api, '{ posts { title } }')
    await run(api, '{ post(id: "1") { title } }')
    expect(api.find).toHaveBeenCalledWith(expect.objectContaining({ locale: 'en' }))
    expect(api.findByID).toHaveBeenCalledWith(expect.objectContaining({ locale: 'en' }))
  })

  it('leaves the locale unchecked when the schema is built without localization', async () => {
    const api = mockApi()
    const result = await run(api, '{ post(id: "1", locale: "xx") { title } }', false)
    expect(result.errors).toBeUndefined()
    expect(api.findByID).toHaveBeenCalledWith(expect.objectContaining({ locale: 'xx' }))
  })
})
