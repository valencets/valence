import { describe, it, expect, vi } from 'vitest'
import { createAdminRoutes } from '../admin/admin-routes.js'
import { createCollectionRegistry } from '../schema/registry.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'
import { makeMockPool, asReq, asRes } from './test-helpers.js'
import type { MockIncomingMessage, MockServerResponse, MockSql } from './test-helpers.js'
import type { IncomingMessage, ServerResponse } from 'node:http'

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

function makeRes (): ServerResponse & { body: string, cookies: string[] } {
  const res: MockServerResponse & { cookies: string[] } = {
    writeHead: vi.fn(),
    end: vi.fn((data?: string) => { res.body = data ?? '' }),
    setHeader: vi.fn((name: string, value: string) => { if (name === 'Set-Cookie') res.cookies.push(value) }),
    getHeader: vi.fn(),
    body: '',
    statusCode: 200,
    cookies: []
  }
  return asRes<{ body: string, cookies: string[] }>(res)
}

function flashOf (res: { cookies: string[] }): { type: string, text: string } | null {
  const cookie = res.cookies.find(c => c.startsWith('cms_flash='))
  const value = cookie?.slice('cms_flash='.length).split(';')[0] ?? ''
  if (value === '') return null
  return JSON.parse(Buffer.from(value, 'base64url').toString('utf-8')) as { type: string, text: string }
}

function setup () {
  const pool = makeMockPool([{ id: '1', title: 'Hello' }])
  const unsafe = (pool.sql as MockSql).unsafe
  // Every query works except writing the revision.
  unsafe.mockImplementation((text: string) => text.includes('INSERT INTO "document_revisions"')
    ? Promise.reject(new Error('relation "document_revisions" does not exist'))
    : Promise.resolve([{ id: '1', title: 'Hello' }]))
  const collections = createCollectionRegistry()
  collections.register(collection({ slug: 'posts', labels: { singular: 'Post', plural: 'Posts' }, fields: [field.text({ name: 'title' })] }))
  const routes = createAdminRoutes(pool, collections, { requireAuth: false })
  return { routes }
}

async function csrfToken (routes: ReturnType<typeof createAdminRoutes>): Promise<string> {
  const res = makeRes()
  await routes.get('/admin/posts/:id/edit')!.GET!(makeReq('GET', '/admin/posts/1/edit'), res, { id: '1' })
  return /name="_csrf" value="([^"]+)"/.exec(res.body)?.[1] ?? ''
}

describe('POST /admin/:slug/:id/edit — revision history', () => {
  it('tells the editor when the revision could not be saved', async () => {
    const { routes } = setup()
    const token = await csrfToken(routes)
    const res = makeRes()
    const body = new URLSearchParams({ _csrf: token, title: 'Changed' }).toString()
    await routes.get('/admin/posts/:id/edit')!.POST!(makeReq('POST', '/admin/posts/1/edit', body), res, { id: '1' })

    expect(vi.mocked(res.writeHead).mock.calls[0]?.[0]).toBe(302)
    const flash = flashOf(res)
    expect(flash?.type).toBe('error')
    expect(flash?.text).toContain('revision could not be saved')
  })
})
