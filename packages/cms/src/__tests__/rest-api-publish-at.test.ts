import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createRestRoutes } from '../api/rest-api.js'
import { createCollectionRegistry, createGlobalRegistry } from '../schema/registry.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'
import { makeMockPool } from './test-helpers.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { okAsync } from '@valencets/resultkit'

vi.mock('../auth/session.js', () => ({
  validateSession: vi.fn()
}))

import { validateSession } from '../auth/session.js'

// REST stripped publish_at, so only Local API callers could schedule a post.

const FUTURE = '2099-01-01T09:00:00.000Z'
const PAST = '2000-01-01T09:00:00.000Z'

beforeEach(() => {
  vi.mocked(validateSession).mockReturnValue(okAsync('user-1'))
})

function makeReq (method: string, url: string, body: unknown): IncomingMessage {
  const payload = Buffer.from(JSON.stringify(body))
  const req = {
    method,
    url,
    headers: { 'content-type': 'application/json', cookie: 'cms_session=valid' },
    on: vi.fn((event: string, cb: (data?: Buffer) => void) => {
      if (event === 'data') cb(payload)
      if (event === 'end') cb()
      return req
    }),
    removeAllListeners: vi.fn(() => req)
  }
  return req as IncomingMessage
}

function makeMockRes (): ServerResponse & { body: string, writeHead: ReturnType<typeof vi.fn> } {
  const res = {
    writeHead: vi.fn(),
    end: vi.fn((data?: string) => { res.body = data ?? '' }),
    body: '',
    statusCode: 200
  }
  return res as ServerResponse & typeof res
}

function setup (drafts: boolean) {
  const pool = makeMockPool([{ id: '1', title: 'T', _status: 'draft' }])
  const collections = createCollectionRegistry()
  collections.register(collection({
    slug: 'posts',
    fields: [field.text({ name: 'title', required: true })],
    ...(drafts ? { versions: { drafts: true } } : {})
  }))
  const routes = createRestRoutes(pool, collections, createGlobalRegistry())
  const writes = (): Array<[string, unknown[]]> =>
    (vi.mocked(pool.sql.unsafe).mock.calls as unknown[][])
      .filter(c => /INSERT|UPDATE/.test(String(c[0])))
      .map(c => [String(c[0]), (c[1] ?? []) as unknown[]])
  return { routes, writes }
}

function errorOf (body: string): string {
  const parsed: { error?: string } = JSON.parse(body)
  return parsed.error ?? ''
}

describe('POST /api/:collection with publish_at', () => {
  it('saves a draft with its schedule', async () => {
    const { routes, writes } = setup(true)
    const res = makeMockRes()
    await routes.get('/api/posts')!.POST!(makeReq('POST', '/api/posts?draft=true', { title: 'Later', publish_at: FUTURE }), res, {})

    expect(res.writeHead).toHaveBeenCalledWith(201, expect.any(Object))
    const insert = writes().find(c => c[0].includes('INSERT'))
    expect(insert?.[0]).toContain('"publish_at"')
    expect(insert?.[1]).toContain(FUTURE)
  })

  it('refuses a schedule on a create that publishes now', async () => {
    const { routes, writes } = setup(true)
    const res = makeMockRes()
    await routes.get('/api/posts')!.POST!(makeReq('POST', '/api/posts', { title: 'Now', publish_at: FUTURE }), res, {})

    expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object))
    expect(errorOf(res.body)).toContain('publish_at')
    expect(writes()).toHaveLength(0)
  })

  it('refuses a time in the past', async () => {
    const { routes, writes } = setup(true)
    const res = makeMockRes()
    await routes.get('/api/posts')!.POST!(makeReq('POST', '/api/posts?draft=true', { title: 'Old', publish_at: PAST }), res, {})

    expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object))
    expect(errorOf(res.body)).toContain('future')
    expect(writes()).toHaveLength(0)
  })

  it('refuses a time without a zone', async () => {
    const { routes, writes } = setup(true)
    const res = makeMockRes()
    await routes.get('/api/posts')!.POST!(makeReq('POST', '/api/posts?draft=true', { title: 'X', publish_at: '2099-01-01T09:00' }), res, {})

    expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object))
    expect(writes()).toHaveLength(0)
  })

  it('refuses publish_at on a collection without drafts instead of dropping it', async () => {
    const { routes, writes } = setup(false)
    const res = makeMockRes()
    await routes.get('/api/posts')!.POST!(makeReq('POST', '/api/posts', { title: 'X', publish_at: FUTURE }), res, {})

    expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object))
    expect(errorOf(res.body)).toContain('drafts')
    expect(writes()).toHaveLength(0)
  })
})

describe('PATCH /api/:collection/:id with publish_at', () => {
  it('schedules a draft with ?draft=true', async () => {
    const { routes, writes } = setup(true)
    const res = makeMockRes()
    await routes.get('/api/posts/:id')!.PATCH!(makeReq('PATCH', '/api/posts/1?draft=true', { publish_at: FUTURE }), res, { id: '1' })

    expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object))
    const update = writes().find(c => c[0].includes('UPDATE'))
    expect(update?.[0]).toContain('"publish_at"')
    expect(update?.[1]).toContain(FUTURE)
  })

  it('cancels a schedule with null', async () => {
    const { routes, writes } = setup(true)
    const res = makeMockRes()
    await routes.get('/api/posts/:id')!.PATCH!(makeReq('PATCH', '/api/posts/1', { publish_at: null }), res, { id: '1' })

    expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object))
    const update = writes().find(c => c[0].includes('UPDATE'))
    expect(update?.[0]).toContain('"publish_at"')
    expect(update?.[1]).toContain(null)
  })

  it('refuses a schedule without ?draft=true', async () => {
    const { routes, writes } = setup(true)
    const res = makeMockRes()
    await routes.get('/api/posts/:id')!.PATCH!(makeReq('PATCH', '/api/posts/1', { publish_at: FUTURE }), res, { id: '1' })

    expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object))
    expect(errorOf(res.body)).toContain('draft=true')
    expect(writes()).toHaveLength(0)
  })

  it('refuses a schedule together with ?publish=true', async () => {
    const { routes, writes } = setup(true)
    const res = makeMockRes()
    await routes.get('/api/posts/:id')!.PATCH!(makeReq('PATCH', '/api/posts/1?publish=true', { publish_at: FUTURE }), res, { id: '1' })

    expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object))
    expect(writes()).toHaveLength(0)
  })

  it('clears the schedule when ?publish=true publishes by hand', async () => {
    const { routes, writes } = setup(true)
    const res = makeMockRes()
    await routes.get('/api/posts/:id')!.PATCH!(makeReq('PATCH', '/api/posts/1?publish=true', { title: 'Go' }), res, { id: '1' })

    expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object))
    const update = writes().find(c => c[0].includes('UPDATE'))
    expect(update?.[0]).toContain('"publish_at"')
  })

  it('refuses publish_at on a collection without drafts', async () => {
    const { routes, writes } = setup(false)
    const res = makeMockRes()
    await routes.get('/api/posts/:id')!.PATCH!(makeReq('PATCH', '/api/posts/1', { publish_at: FUTURE }), res, { id: '1' })

    expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object))
    expect(writes()).toHaveLength(0)
  })
})
