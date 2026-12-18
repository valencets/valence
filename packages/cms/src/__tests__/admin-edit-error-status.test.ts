import { describe, it, expect, vi } from 'vitest'
import { createAdminRoutes } from '../admin/admin-routes.js'
import { createCollectionRegistry } from '../schema/registry.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'
import { makeMockPool, asReq, asRes } from './test-helpers.js'
import type { MockIncomingMessage, MockServerResponse } from './test-helpers.js'
import type { IncomingMessage, ServerResponse } from 'node:http'

// The edit form does not post `_status`, so a rejected save (bad CSRF token,
// failed validation) re-rendered a published document with a "Draft" badge
// and without its Unpublish button.

function makeReq (method: string, url: string, body: string = ''): IncomingMessage {
  const req: MockIncomingMessage = {
    method,
    url,
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: '' },
    on: vi.fn((event: string, cb: (data?: Buffer) => void) => {
      if (event === 'data' && body) cb(Buffer.from(body))
      if (event === 'end') cb()
      return req
    }),
    removeAllListeners: vi.fn(() => req)
  }
  return asReq(req)
}

function makeRes (): ServerResponse & { body: string } {
  const res: MockServerResponse = {
    writeHead: vi.fn(),
    end: vi.fn((data?: string) => { res.body = data ?? '' }),
    setHeader: vi.fn(),
    getHeader: vi.fn(),
    body: '',
    statusCode: 200
  }
  return asRes<{ body: string }>(res)
}

function setup (pool = makeMockPool([{ id: '1', title: 'Hello', _status: 'published' }])) {
  const collections = createCollectionRegistry()
  collections.register(collection({
    slug: 'posts',
    labels: { singular: 'Post', plural: 'Posts' },
    fields: [field.text({ name: 'title', required: true }), field.email({ name: 'contact' })],
    versions: { drafts: true }
  }))
  return createAdminRoutes(pool, collections, { requireAuth: false })
}

async function csrfToken (routes: ReturnType<typeof createAdminRoutes>): Promise<string> {
  const res = makeRes()
  await routes.get('/admin/posts/:id/edit')!.GET!(makeReq('GET', '/admin/posts/1/edit'), res, { id: '1' })
  return /name="_csrf" value="([^"]+)"/.exec(res.body)?.[1] ?? ''
}

async function post (routes: ReturnType<typeof createAdminRoutes>, fields: Record<string, string>): Promise<ServerResponse & { body: string }> {
  const res = makeRes()
  const body = new URLSearchParams(fields).toString()
  await routes.get('/admin/posts/:id/edit')!.POST!(makeReq('POST', '/admin/posts/1/edit', body), res, { id: '1' })
  return res
}

describe('POST /admin/:slug/:id/edit error page — document status', () => {
  it('keeps the Published badge when the CSRF token is rejected (403)', async () => {
    const routes = setup()
    const res = await post(routes, { _csrf: 'not-a-token', title: 'Changed' })

    expect(vi.mocked(res.writeHead).mock.calls[0]?.[0]).toBe(403)
    expect(res.body).toContain('status-badge status-published')
    expect(res.body).not.toContain('status-badge status-draft')
    expect(res.body).toContain('/admin/posts/1/unpublish')
    // The user's unsaved edit is still in the form.
    expect(res.body).toContain('value="Changed"')
  })

  it('keeps the Published badge when validation fails (400)', async () => {
    const routes = setup()
    const token = await csrfToken(routes)
    const res = await post(routes, { _csrf: token, title: 'Changed', contact: 'not an email' })

    expect(vi.mocked(res.writeHead).mock.calls[0]?.[0]).toBe(400)
    expect(res.body).toContain('status-badge status-published')
    expect(res.body).not.toContain('status-badge status-draft')
  })

  it('does not take the status from the posted form', async () => {
    const routes = setup()
    const res = await post(routes, { _csrf: 'not-a-token', title: 'Changed', _status: 'draft' })

    expect(res.body).toContain('status-badge status-published')
  })

  it('keeps the Published badge and the edit when the save itself fails (400)', async () => {
    const pool = makeMockPool([{ id: '1', title: 'Hello', _status: 'published' }])
    const routes = setup(pool)
    const token = await csrfToken(routes)
    vi.mocked(pool.sql.begin).mockImplementation(() => Promise.reject(new Error('deadlock detected')))
    const res = await post(routes, { _csrf: token, title: 'Changed' })

    expect(vi.mocked(res.writeHead).mock.calls[0]?.[0]).toBe(400)
    expect(res.body).toContain('deadlock detected')
    expect(res.body).toContain('status-badge status-published')
    expect(res.body).not.toContain('status-badge status-draft')
    expect(res.body).toContain('/admin/posts/1/unpublish')
    expect(res.body).toContain('value="Changed"')
  })

  it('keeps the Published badge when the request body cannot be read', async () => {
    const routes = setup()
    const req: MockIncomingMessage = {
      method: 'POST',
      url: '/admin/posts/1/edit',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: '' },
      on: vi.fn((event: string, cb: (data?: Buffer | Error) => void) => {
        if (event === 'error') cb(new Error('stream error'))
        return req
      }),
      removeAllListeners: vi.fn(() => req)
    }
    const res = makeRes()
    await routes.get('/admin/posts/:id/edit')!.POST!(asReq(req), res, { id: '1' })

    expect(vi.mocked(res.writeHead).mock.calls[0]?.[0]).toBe(400)
    expect(res.body).toContain('Bad request')
    expect(res.body).toContain('status-badge status-published')
    expect(res.body).not.toContain('status-badge status-draft')
  })
})
