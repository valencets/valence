import { describe, it, expect, vi } from 'vitest'
import { graphql } from 'graphql'
import { okAsync } from '@valencets/resultkit'
import { generateGraphQLSchema } from '../schema-generator.js'
import type { CollectionConfig, LocalApi } from '@valencets/cms'

// A json field is a GraphQL String, but the Local API reads a JSONB column as the value
// itself: every read of a stored object answered null and "String cannot represent value".
// The value goes out as its JSON text; a string stays as it is.

const things: CollectionConfig = {
  slug: 'things',
  timestamps: false,
  fields: [{ type: 'json', name: 'meta' }]
}

async function readMeta (meta: unknown): Promise<{ data?: unknown, errors?: readonly string[] }> {
  const api = { findByID: vi.fn().mockReturnValue(okAsync({ id: '1', meta })) }
  const schema = generateGraphQLSchema([things], api as object as LocalApi)
  const result = await graphql({ schema, source: '{ thing(id: "1") { meta } }' })
  return { data: result.data ?? undefined, errors: result.errors?.map(e => e.message) }
}

describe('GraphQL json output', () => {
  it('answers an object as its JSON text', async () => {
    expect(await readMeta({ a: 1, list: [1, 2] })).toEqual({ data: { thing: { meta: '{"a":1,"list":[1,2]}' } }, errors: undefined })
  })

  it('answers an array, a number and a boolean as JSON text', async () => {
    expect((await readMeta([1, 'x'])).data).toEqual({ thing: { meta: '[1,"x"]' } })
    expect((await readMeta(5)).data).toEqual({ thing: { meta: '5' } })
    expect((await readMeta(true)).data).toEqual({ thing: { meta: 'true' } })
  })

  it('leaves a string and null as they are', async () => {
    expect((await readMeta('plain')).data).toEqual({ thing: { meta: 'plain' } })
    expect((await readMeta(null)).data).toEqual({ thing: { meta: null } })
  })
})
