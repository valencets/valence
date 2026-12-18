import { describe, it, expect } from 'vitest'
import type { DbPool } from '@valencets/db'
import { createLocalApi } from '../api/local-api.js'
import { createCollectionRegistry, createGlobalRegistry } from '../schema/registry.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'
import { CmsErrorCode } from '../schema/types.js'
import type { DocumentData } from '../db/query-builder.js'
import { makeMockPool } from './test-helpers.js'

// The Local API wrote whatever it was given: '' in a required text field, a JSON string in a
// multiselect, 'soon' in a date. REST and the admin refuse those before they call it; the
// Local API is also what GraphQL, the media upload and user code call, so it checks too.

const OWNER = '6f9619ff-8b86-4d11-b42d-00c04fc964ff'

const tasks = collection({
  slug: 'tasks',
  fields: [
    field.text({ name: 'title', required: true }),
    field.number({ name: 'rank' }),
    field.select({ name: 'status', options: [{ label: 'Open', value: 'open' }, { label: 'Done', value: 'done' }] }),
    field.multiselect({ name: 'tags', options: [{ label: 'X', value: 'x' }, { label: 'Y', value: 'y' }] }),
    field.relation({ name: 'owner', relationTo: 'users' }),
    field.date({ name: 'due' }),
    field.json({ name: 'meta' })
  ]
})

const notes = collection({
  slug: 'notes',
  versions: { drafts: true },
  fields: [
    field.text({ name: 'title', required: true }),
    field.text({ name: 'body', required: true })
  ]
})

const pages = collection({
  slug: 'pages',
  fields: [
    field.text({ name: 'title', required: true, localized: true }),
    field.text({ name: 'slug', required: true })
  ]
})

function setup (localized = false): { api: ReturnType<typeof createLocalApi>, pool: DbPool } {
  const pool = makeMockPool([{ id: OWNER, title: 'Row' }])
  const collections = createCollectionRegistry()
  collections.register(tasks)
  collections.register(notes)
  collections.register(pages)
  const api = localized
    ? createLocalApi(pool, collections, createGlobalRegistry(), 'en', { locales: ['en', 'es'] })
    : createLocalApi(pool, collections, createGlobalRegistry())
  return { api, pool }
}

function sqlCalls (pool: DbPool): ReadonlyArray<readonly unknown[]> {
  const unsafe = pool.sql.unsafe as unknown as { mock: { calls: ReadonlyArray<readonly unknown[]> } }
  return unsafe.mock.calls
}

async function createError (data: DocumentData): Promise<{ code: string, message: string, wrote: boolean }> {
  const { api, pool } = setup()
  const result = await api.create({ collection: 'tasks', data })
  expect(result.isErr()).toBe(true)
  const error = result.isErr() ? result.error : { code: '', message: '' }
  return { code: error.code, message: error.message, wrote: sqlCalls(pool).length > 0 }
}

describe('Local API create validates like REST', () => {
  it('refuses a blank required text field with INVALID_INPUT and writes nothing', async () => {
    const error = await createError({ title: '' })
    expect(error).toEqual({ code: CmsErrorCode.INVALID_INPUT, message: 'Validation failed: title: Required', wrote: false })
  })

  it('refuses a document that leaves out a required field', async () => {
    const error = await createError({ rank: 2 })
    expect(error.code).toBe(CmsErrorCode.INVALID_INPUT)
    expect(error.message).toMatch(/^Validation failed: title: /)
  })

  it('refuses a number that is not a whole number', async () => {
    const error = await createError({ title: 'A', rank: 1.5 })
    expect(error.code).toBe(CmsErrorCode.INVALID_INPUT)
    expect(error.message).toMatch(/^Validation failed: rank: /)
  })

  it('refuses text that is not a number', async () => {
    const error = await createError({ title: 'A', rank: 'many' })
    expect(error.message).toMatch(/^Validation failed: rank: /)
  })

  it('refuses a select value that is not an option', async () => {
    const error = await createError({ title: 'A', status: 'lost' })
    expect(error.message).toMatch(/^Validation failed: status: /)
  })

  it('refuses a multiselect given as a JSON string', async () => {
    const error = await createError({ title: 'A', tags: JSON.stringify(['x']) })
    expect(error.message).toMatch(/^Validation failed: tags: /)
  })

  it('refuses a multiselect value that is not an option', async () => {
    const error = await createError({ title: 'A', tags: ['x', 'z'] as unknown as DocumentData['tags'] })
    expect(error.message).toMatch(/^Validation failed: tags\.1: /)
  })

  it('refuses a relation that is not a UUID', async () => {
    const error = await createError({ title: 'A', owner: 'bob' })
    expect(error.message).toMatch(/^Validation failed: owner: /)
  })

  it('refuses a date that is not an ISO 8601 date', async () => {
    const error = await createError({ title: 'A', due: 'soon' })
    expect(error.message).toBe('Validation failed: due: Must be an ISO 8601 date')
  })

  it('refuses JSON text that does not parse', async () => {
    const error = await createError({ title: 'A', meta: '{oops' })
    expect(error.message).toBe('Validation failed: meta: Invalid JSON')
  })

  it('takes a json field as an array or an object, as code that is not a form writes it', async () => {
    const { api } = setup()
    const asArray = await api.create({ collection: 'tasks', data: { title: 'A', meta: [{ id: OWNER }] as unknown as DocumentData['meta'] } })
    expect(asArray.isOk()).toBe(true)
    const asObject = await api.create({ collection: 'tasks', data: { title: 'A', meta: { depth: 2 } as unknown as DocumentData['meta'] } })
    expect(asObject.isOk()).toBe(true)
  })

  it('takes a date as a Date, written as its UTC time', async () => {
    const { api, pool } = setup()
    const result = await api.create({ collection: 'tasks', data: { title: 'A', due: new Date(Date.UTC(2026, 11, 1, 10)) as unknown as DocumentData['due'] } })
    expect(result.isOk()).toBe(true)
    expect(sqlCalls(pool).map(call => call[1]).flat()).toContain('2026-12-01T10:00:00.000Z')
  })

  it('refuses an invalid Date', async () => {
    const error = await createError({ title: 'A', due: new Date('soon') as unknown as DocumentData['due'] })
    expect(error.message).toBe('Validation failed: due: Must be an ISO 8601 date')
  })

  it('refuses a json value that JSON cannot hold', async () => {
    const error = await createError({ title: 'A', meta: Number.NaN })
    expect(error.message).toMatch(/^Validation failed: meta: /)
  })

  it('lists every refused field in one message', async () => {
    const error = await createError({ title: '', status: 'lost' })
    expect(error.message).toMatch(/^Validation failed: title: Required; status: /)
  })

  it('writes a date with a time and no zone as UTC, as REST does', async () => {
    const { api, pool } = setup()
    const result = await api.create({ collection: 'tasks', data: { title: 'A', due: '2026-12-01T10:00' } })
    expect(result.isOk()).toBe(true)
    const params = sqlCalls(pool).map(call => call[1]).flat()
    expect(params).toContain('2026-12-01T10:00Z')
  })

  it('stores a blank optional value as null, as REST does', async () => {
    const { api, pool } = setup()
    const result = await api.create({ collection: 'tasks', data: { title: 'A', status: '', due: ' ' } })
    expect(result.isOk()).toBe(true)
    const params = sqlCalls(pool).map(call => call[1]).flat()
    expect(params).not.toContain('')
    expect(params).not.toContain(' ')
  })

  it('lets a draft leave required fields out, as REST does', async () => {
    const { api } = setup()
    const result = await api.create({ collection: 'notes', data: { title: 'Half done' }, draft: true })
    expect(result.isOk()).toBe(true)
  })

  it('still refuses a draft value of the wrong type', async () => {
    const { api } = setup()
    const result = await api.create({ collection: 'notes', data: { title: 7 }, draft: true })
    expect(result.isErr() && result.error.message).toMatch(/^Validation failed: title: /)
  })

  it('checks each locale of a value that names its locales', async () => {
    const { api } = setup(true)
    const result = await api.create({ collection: 'pages', data: { title: { en: 'Hello', es: '' }, slug: 'hello' } as unknown as DocumentData })
    expect(result.isErr() && result.error.message).toBe('Validation failed: title.es: Required')
  })

  it('takes a value that names its locales when each locale is valid', async () => {
    const { api } = setup(true)
    const result = await api.create({ collection: 'pages', data: { title: { en: 'Hello', es: 'Hola' }, slug: 'hello' } as unknown as DocumentData })
    expect(result.isOk()).toBe(true)
  })
})

describe('Local API update validates only the fields sent', () => {
  it('takes a partial update that leaves required fields out', async () => {
    const { api } = setup()
    const result = await api.update({ collection: 'tasks', id: OWNER, data: { rank: 3 } })
    expect(result.isOk()).toBe(true)
  })

  it('refuses a blank required field in an update', async () => {
    const { api, pool } = setup()
    const result = await api.update({ collection: 'tasks', id: OWNER, data: { title: '  ' } })
    expect(result.isErr() && result.error).toEqual({ code: CmsErrorCode.INVALID_INPUT, message: 'Validation failed: title: Required' })
    expect(sqlCalls(pool)).toHaveLength(0)
  })

  it('refuses a wrong type in an update', async () => {
    const { api } = setup()
    const result = await api.update({ collection: 'tasks', id: OWNER, data: { tags: 'x' } })
    expect(result.isErr() && result.error.message).toMatch(/^Validation failed: tags: /)
  })

  it('refuses a bad date in an update and writes a zone-less time as UTC', async () => {
    const { api, pool } = setup()
    const bad = await api.update({ collection: 'tasks', id: OWNER, data: { due: '2026-02-30' } })
    expect(bad.isErr() && bad.error.message).toBe('Validation failed: due: Must be an ISO 8601 date')
    const good = await api.update({ collection: 'tasks', id: OWNER, data: { due: '2026-12-01 10:00:00' } })
    expect(good.isOk()).toBe(true)
    expect(sqlCalls(pool).map(call => call[1]).flat()).toContain('2026-12-01T10:00:00Z')
  })

  it('checks each locale of an update value that names its locales', async () => {
    const { api } = setup(true)
    const result = await api.update({ collection: 'pages', id: OWNER, data: { title: { es: ' ' } } as unknown as DocumentData })
    expect(result.isErr() && result.error.message).toBe('Validation failed: title.es: Required')
  })

  it('passes system columns through untouched', async () => {
    const { api, pool } = setup()
    const result = await api.update({ collection: 'notes', id: OWNER, data: { title: 'Done' }, publish: true })
    expect(result.isOk()).toBe(true)
    const sql = sqlCalls(pool).map(call => String(call[0])).join('\n')
    expect(sql).toContain('"_status"')
    expect(sql).toContain('"publish_at"')
  })
})
