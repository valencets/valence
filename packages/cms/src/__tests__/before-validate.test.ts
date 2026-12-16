import { describe, it, expect } from 'vitest'
import { createLocalApi } from '../api/local-api.js'
import { runBeforeValidate } from '../hooks/before-validate.js'
import { createCollectionRegistry, createGlobalRegistry } from '../schema/registry.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'
import { makeMockPool } from './test-helpers.js'
import type { HookArgs, HookFunction } from '../hooks/hook-types.js'

function tracer (calls: string[], name: string): HookFunction {
  return ({ data }: HookArgs) => { calls.push(name); return { ...data, [name]: 'ran' } }
}

function posts (calls: string[]) {
  return collection({
    slug: 'posts',
    fields: [
      field.text({ name: 'title', required: true, hooks: { beforeValidate: [tracer(calls, 'fieldHook')] } }),
      field.text({ name: 'slug', required: true })
    ],
    hooks: { beforeValidate: [tracer(calls, 'collectionHook')] }
  })
}

describe('runBeforeValidate', () => {
  it('runs the field hooks, then the collection hooks, and returns what the last one returned', async () => {
    const calls: string[] = []
    const result = await runBeforeValidate(posts(calls), { title: 'T' })
    expect(calls).toEqual(['fieldHook', 'collectionHook'])
    expect(result.isOk() && result.value).toEqual({ title: 'T', fieldHook: 'ran', collectionHook: 'ran' })
  })

  it('passes the document id to the hooks on an update', async () => {
    const ids: Array<string | undefined> = []
    const col = collection({ slug: 'posts', fields: [field.text({ name: 'title' })], hooks: { beforeValidate: [({ id }) => { ids.push(id); return undefined }] } })
    await runBeforeValidate(col, { title: 'T' }, 'p1')
    expect(ids).toEqual(['p1'])
  })

  it('fails with the hook rejection message', async () => {
    const col = collection({ slug: 'posts', fields: [field.text({ name: 'title' })], hooks: { beforeValidate: [() => Promise.reject(new Error('no'))] } })
    const result = await runBeforeValidate(col, { title: 'T' })
    expect(result.isErr() && result.error.message).toBe('no')
  })
})

describe('Local API skipBeforeValidate', () => {
  function setup () {
    const calls: string[] = []
    const collections = createCollectionRegistry()
    collections.register(posts(calls))
    const api = createLocalApi(makeMockPool([{ id: 'p1', title: 'T', slug: 's' }]), collections, createGlobalRegistry())
    return { api, calls }
  }

  it('create runs beforeValidate when the caller has not', async () => {
    const s = setup()
    await s.api.create({ collection: 'posts', data: { title: 'T', slug: 's' } })
    expect(s.calls).toEqual(['fieldHook', 'collectionHook'])
  })

  it('create skips beforeValidate when the caller already ran it', async () => {
    const s = setup()
    const result = await s.api.create({ collection: 'posts', data: { title: 'T', slug: 's' }, skipBeforeValidate: true })
    expect(result.isOk()).toBe(true)
    expect(s.calls).toEqual([])
  })

  it('update skips beforeValidate when the caller already ran it', async () => {
    const s = setup()
    const result = await s.api.update({ collection: 'posts', id: 'p1', data: { title: 'T' }, skipBeforeValidate: true })
    expect(result.isOk()).toBe(true)
    expect(s.calls).toEqual([])
  })
})
