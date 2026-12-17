import { describe, it, expect, vi } from 'vitest'
import { graphql } from 'graphql'
import { errAsync, okAsync } from '@valencets/resultkit'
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

// Mutations took no locale: a create stored the bare value in the JSONB column (read null in
// every locale) and answered with the raw `{ en: ... }` object, which a String cannot carry.
describe('GraphQL mutation locale argument', () => {
  function writeApi (): MockApi & { readonly create: ReturnType<typeof vi.fn>, readonly update: ReturnType<typeof vi.fn> } {
    return {
      ...mockApi(),
      create: vi.fn().mockReturnValue(okAsync({ id: '1', title: { es: 'Hola' } })),
      update: vi.fn().mockReturnValue(okAsync({ id: '1', title: { en: 'Hi', es: 'Hola' } }))
    }
  }

  it('creates in the asked locale and answers with the document read in it', async () => {
    const api = writeApi()
    const result = await run(api, 'mutation { createPost(locale: "es", data: { title: "Hola" }) { id title } }')
    expect(result.errors).toBeUndefined()
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ collection: 'posts', locale: 'es' }))
    expect(api.findByID).toHaveBeenCalledWith(expect.objectContaining({ collection: 'posts', id: '1', locale: 'es', includeDrafts: true }))
    expect(result.data).toEqual({ createPost: { id: '1', title: 'Hola' } })
  })

  it('updates in the asked locale and answers with the document read in it', async () => {
    const api = writeApi()
    const result = await run(api, 'mutation { updatePost(id: "1", locale: "es", data: { title: "Hola" }) { title } }')
    expect(result.errors).toBeUndefined()
    expect(api.update).toHaveBeenCalledWith(expect.objectContaining({ collection: 'posts', id: '1', locale: 'es' }))
    expect(result.data).toEqual({ updatePost: { title: 'Hola' } })
  })

  it('writes in the default locale when the mutation names none', async () => {
    const api = writeApi()
    await run(api, 'mutation { createPost(data: { title: "Hi" }) { title } }')
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ locale: 'en' }))
  })

  it('refuses an unknown locale without writing', async () => {
    const api = writeApi()
    const result = await run(api, 'mutation { createPost(locale: "xx", data: { title: "X" }) { title } }')
    expect(result.errors?.[0]?.message).toBe('Invalid locale: xx')
    expect(result.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT')
    expect(api.create).not.toHaveBeenCalled()
    const update = await run(api, 'mutation { updatePost(id: "1", locale: "xx", data: { title: "X" }) { title } }')
    expect(update.errors?.[0]?.message).toBe('Invalid locale: xx')
    expect(api.update).not.toHaveBeenCalled()
  })

  it('answers with the written document as it is when the app has no localization', async () => {
    const api = writeApi()
    api.create.mockReturnValue(okAsync({ id: '1', title: 'Plain' }))
    const result = await run(api, 'mutation { createPost(data: { title: "Plain" }) { title } }', false)
    expect(result.data).toEqual({ createPost: { title: 'Plain' } })
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ locale: undefined }))
    expect(api.findByID).not.toHaveBeenCalled()
  })

  // The write has landed when the read-back runs: an error there told the client the write failed
  it('answers from the written document in the locale when the read-back fails', async () => {
    const api = writeApi()
    api.findByID.mockReturnValue(errAsync({ code: 'INTERNAL', message: 'connection lost' }))
    const result = await run(api, 'mutation { updatePost(id: "1", locale: "es", data: { title: "Hola" }) { id title } }')
    expect(result.errors).toBeUndefined()
    expect(result.data).toEqual({ updatePost: { id: '1', title: 'Hola' } })
  })

  it('answers from the written document in the locale when the read-back finds nothing', async () => {
    const api = writeApi()
    api.findByID.mockReturnValue(okAsync(null))
    const result = await run(api, 'mutation { createPost(locale: "es", data: { title: "Hola" }) { title } }')
    expect(result.errors).toBeUndefined()
    expect(result.data).toEqual({ createPost: { title: 'Hola' } })
  })
})
