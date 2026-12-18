import { describe, it, expect, vi } from 'vitest'
import { createAdminRoutes } from '../admin/admin-routes.js'
import { renderEditView } from '../admin/edit-view.js'
import { createCollectionRegistry } from '../schema/registry.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'
import { makeMockPool, asReq, asRes } from './test-helpers.js'
import type { MockIncomingMessage, MockServerResponse } from './test-helpers.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { CollectionConfig } from '../schema/collection.js'

// #387: the edit view of a published document renders an Unpublish form whose route
// was never registered.

function makeVersionedPosts (): CollectionConfig {
  return collection({
    slug: 'posts',
    labels: { singular: 'Post', plural: 'Posts' },
    versions: { drafts: true },
    fields: [
      field.text({ name: 'title', required: true }),
      field.slug({ name: 'slug', required: true })
    ]
  })
}

function makeMockReq (body: string): IncomingMessage {
  const req: MockIncomingMessage = {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    url: '/admin/posts/abc/unpublish',
    method: 'POST',
    on: vi.fn((event: string, cb: (data?: Buffer) => void) => {
      if (event === 'data') cb(Buffer.from(body))
      if (event === 'end') cb()
      return req
    }),
    removeAllListeners: vi.fn(() => req)
  }
  return asReq(req)
}

function makeMockRes (): ServerResponse & { writeHead: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; setHeader: ReturnType<typeof vi.fn> } {
  const res: MockServerResponse = {
    writeHead: vi.fn(),
    end: vi.fn(),
    setHeader: vi.fn(),
    body: '',
    statusCode: 200
  }
  return asRes<{ writeHead: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; setHeader: ReturnType<typeof vi.fn> }>(res)
}

async function getValidCsrfToken (routes: ReturnType<typeof createAdminRoutes>): Promise<string> {
  const getReq: MockIncomingMessage = { headers: {}, url: '/admin/posts/new', method: 'GET', on: vi.fn(), removeAllListeners: vi.fn() }
  let htmlBody = ''
  const getRes: MockServerResponse = {
    writeHead: vi.fn(),
    end: vi.fn((data: string) => { htmlBody = data }),
    setHeader: vi.fn(),
    body: '',
    statusCode: 200
  }
  await routes.get('/admin/posts/new')!.GET!(asReq(getReq), asRes(getRes), {})
  return /name="_csrf" value="([^"]+)"/.exec(htmlBody)?.[1] ?? ''
}

describe('admin unpublish route (#387)', () => {
  it('every form on the edit view of a published document posts to a registered route', () => {
    const col = makeVersionedPosts()
    const registry = createCollectionRegistry()
    registry.register(col)
    const routes = createAdminRoutes(makeMockPool(), registry, { requireAuth: false })
    const html = renderEditView(col, { id: 'abc', title: 'T', slug: 't', _status: 'published' }, 'tok')

    const actions = [...html.matchAll(/<form[^>]*action="([^"]+)"[^>]*method="POST"/g)].map(m => m[1] ?? '')
    expect(actions).toContain('/admin/posts/abc/unpublish')
    for (const action of actions) {
      const pattern = action.replace('/abc/', '/:id/').replace(/\/abc$/, '/:id')
      expect(routes.get(pattern)?.POST, `no POST route for ${action}`).toBeDefined()
    }
  })

  it('POST with a valid CSRF token sets the document back to draft and redirects to its edit page', async () => {
    const registry = createCollectionRegistry()
    registry.register(makeVersionedPosts())
    const pool = makeMockPool([{ id: 'abc', title: 'T', slug: 't', _status: 'draft' }])
    const routes = createAdminRoutes(pool, registry, { requireAuth: false })
    const token = await getValidCsrfToken(routes)
    const res = makeMockRes()

    await routes.get('/admin/posts/:id/unpublish')!.POST!(makeMockReq(`_csrf=${encodeURIComponent(token)}`), res, { id: 'abc' })

    const unsafeCalls = vi.mocked(pool.sql.unsafe).mock.calls as unknown[][]
    const updateCall = unsafeCalls.find(call => String(call[0]).startsWith('UPDATE'))
    expect(updateCall?.[1]).toEqual(expect.arrayContaining(['abc', 'draft']))
    expect(res.writeHead).toHaveBeenCalledWith(302, expect.objectContaining({ Location: '/admin/posts/abc/edit' }))
  })

  it('POST with an invalid CSRF token returns 403 and changes nothing', async () => {
    const registry = createCollectionRegistry()
    registry.register(makeVersionedPosts())
    const pool = makeMockPool()
    const routes = createAdminRoutes(pool, registry, { requireAuth: false })
    const res = makeMockRes()

    await routes.get('/admin/posts/:id/unpublish')!.POST!(makeMockReq('_csrf=invalid'), res, { id: 'abc' })

    expect(res.writeHead).toHaveBeenCalledWith(403, expect.objectContaining({ Location: '/admin/posts/abc/edit' }))
    expect(vi.mocked(pool.sql.unsafe)).not.toHaveBeenCalled()
  })
})
