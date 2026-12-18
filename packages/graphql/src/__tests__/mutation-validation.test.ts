import { describe, it, expect, vi } from 'vitest'
import { graphql, GraphQLInputObjectType, GraphQLNonNull } from 'graphql'
import { okAsync, errAsync } from '@valencets/resultkit'
import type { CollectionConfig, LocalApi } from '@valencets/cms'
import { generateGraphQLSchema } from '../schema-generator.js'

// The mutations answered every Local API refusal with a bare message and no code, the update
// mutation took the create input (so it demanded every required field again), and a group,
// array or blocks field, which GraphQL takes as a String, reached the Local API as text.

const members: CollectionConfig = {
  slug: 'members',
  timestamps: false,
  fields: [
    { type: 'text', name: 'name', required: true },
    { type: 'number', name: 'rank' },
    { type: 'group', name: 'seo', fields: [{ type: 'text', name: 'metaTitle' }] },
    { type: 'array', name: 'links', fields: [{ type: 'text', name: 'href' }] }
  ]
}

function makeApi (): LocalApi {
  return {
    find: vi.fn().mockReturnValue(okAsync([])),
    findByID: vi.fn().mockReturnValue(okAsync(null)),
    create: vi.fn().mockReturnValue(okAsync({ id: '1', name: 'Ada' })),
    update: vi.fn().mockReturnValue(okAsync({ id: '1', name: 'Ada' })),
    delete: vi.fn().mockReturnValue(okAsync({ id: '1' })),
    count: vi.fn().mockReturnValue(okAsync(0)),
    findGlobal: vi.fn().mockReturnValue(okAsync(null)),
    updateGlobal: vi.fn().mockReturnValue(okAsync({})),
    unpublish: vi.fn().mockReturnValue(okAsync({ id: '1' }))
  } as unknown as LocalApi
}

interface Reply {
  readonly data?: { readonly [key: string]: unknown } | null | undefined
  readonly errors?: ReadonlyArray<{ readonly message: string, readonly code: unknown }> | undefined
}

async function run (api: LocalApi, source: string): Promise<Reply> {
  const result = await graphql({ schema: generateGraphQLSchema([members], api), source })
  return { data: result.data, errors: result.errors?.map(e => ({ message: e.message, code: e.extensions['code'] })) }
}

function sentData (fn: LocalApi['create'] | LocalApi['update']): unknown {
  const calls = (fn as ReturnType<typeof vi.fn>).mock.calls
  return (calls[0]?.[0] as { data?: unknown } | undefined)?.data
}

describe('GraphQL mutations answer a refusal with its code', () => {
  it('a create refused by the Local API answers INVALID_INPUT with its message', async () => {
    const api = makeApi()
    ;(api.create as ReturnType<typeof vi.fn>).mockReturnValue(errAsync({ code: 'INVALID_INPUT', message: 'Validation failed: name: Required' }))
    const reply = await run(api, 'mutation { createMember(data: { name: "" }) { id } }')
    expect(reply.errors).toEqual([{ message: 'Validation failed: name: Required', code: 'INVALID_INPUT' }])
  })

  it('an update refused by the Local API answers INVALID_INPUT with its message', async () => {
    const api = makeApi()
    ;(api.update as ReturnType<typeof vi.fn>).mockReturnValue(errAsync({ code: 'INVALID_INPUT', message: 'Validation failed: rank: Too small' }))
    const reply = await run(api, 'mutation { updateMember(id: "1", data: { rank: -1 }) { id } }')
    expect(reply.errors).toEqual([{ message: 'Validation failed: rank: Too small', code: 'INVALID_INPUT' }])
  })

  it('a missing document answers NOT_FOUND', async () => {
    const api = makeApi()
    ;(api.update as ReturnType<typeof vi.fn>).mockReturnValue(errAsync({ code: 'NOT_FOUND', message: 'members 9 not found' }))
    const reply = await run(api, 'mutation { updateMember(id: "9", data: { rank: 1 }) { id } }')
    expect(reply.errors?.[0]?.code).toBe('NOT_FOUND')
  })
})

describe('GraphQL update takes only the fields it changes', () => {
  it('has its own input with every field optional', () => {
    const schema = generateGraphQLSchema([members])
    const update = schema.getMutationType()?.getFields()['updateMember']
    const dataType = update?.args.find(a => a.name === 'data')?.type
    expect(dataType).toBeInstanceOf(GraphQLNonNull)
    const input = (dataType as GraphQLNonNull<GraphQLInputObjectType>).ofType
    expect(input.name).toBe('MemberUpdateInput')
    expect(Object.values(input.getFields()).some(f => f.type instanceof GraphQLNonNull)).toBe(false)
  })

  it('keeps required fields required on create', () => {
    const schema = generateGraphQLSchema([members])
    const input = schema.getType('MemberInput') as GraphQLInputObjectType
    expect(input.getFields()['name']?.type).toBeInstanceOf(GraphQLNonNull)
  })

  it('sends the Local API only the fields given', async () => {
    const api = makeApi()
    const reply = await run(api, 'mutation { updateMember(id: "1", data: { rank: 3 }) { id } }')
    expect(reply.errors).toBeUndefined()
    expect({ ...sentData(api.update) as object }).toEqual({ rank: 3 })
  })
})

describe('GraphQL group, array and blocks inputs are JSON text', () => {
  it('reaches the Local API as the value the text holds', async () => {
    const api = makeApi()
    const reply = await run(api, 'mutation { createMember(data: { name: "Ada", seo: "{\\"metaTitle\\":\\"M\\"}", links: "[{\\"href\\":\\"/a\\"}]" }) { id } }')
    expect(reply.errors).toBeUndefined()
    expect({ ...sentData(api.create) as object }).toEqual({ name: 'Ada', seo: { metaTitle: 'M' }, links: [{ href: '/a' }] })
  })

  it('refuses text that is not JSON with INVALID_INPUT and calls nothing', async () => {
    const api = makeApi()
    const reply = await run(api, 'mutation { updateMember(id: "1", data: { seo: "{oops" }) { id } }')
    expect(reply.errors).toEqual([{ message: 'Validation failed: seo: Invalid JSON', code: 'INVALID_INPUT' }])
    expect(api.update).not.toHaveBeenCalled()
  })
})
