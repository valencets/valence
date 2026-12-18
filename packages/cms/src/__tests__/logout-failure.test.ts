import { describe, it, expect, vi } from 'vitest'
import { createAuthRoutes } from '../auth/auth-routes.js'
import { createAdminRoutes } from '../admin/admin-routes.js'
import { createCollectionRegistry } from '../schema/registry.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'
import { makeErrorPool, asReq, asRes } from './test-helpers.js'
import type { MockIncomingMessage, MockServerResponse } from './test-helpers.js'
import type { IncomingMessage, ServerResponse } from 'node:http'

// When the session row cannot be soft-deleted, the session id stays valid on
// the server. Telling the user "logged out" would be a lie they act on.

function makeReq (cookie: string): IncomingMessage {
  const req: MockIncomingMessage = {
    method: 'POST',
    url: '',
    headers: { cookie },
    socket: {},
    on: vi.fn((event: string, cb: (data?: Buffer) => void) => {
      if (event === 'end') cb()
      return req
    }),
    removeAllListeners: vi.fn(() => req)
  }
  return asReq(req)
}

function makeRes (): ServerResponse & { body: string, headers: Record<string, string | string[]> } {
  const res: MockServerResponse & { headers: Record<string, string | string[]> } = {
    writeHead: vi.fn((_code: number, headers?: Record<string, string | string[]>) => { Object.assign(res.headers, headers ?? {}) }),
    end: vi.fn((data?: string) => { res.body = data ?? '' }),
    setHeader: vi.fn((name: string, value: string | string[]) => { res.headers[name] = value }),
    getHeader: vi.fn(),
    body: '',
    statusCode: 200,
    headers: {}
  }
  return asRes<{ body: string, headers: Record<string, string | string[]> }>(res)
}

function registry () {
  const reg = createCollectionRegistry()
  reg.register(collection({ slug: 'users', auth: true, fields: [field.text({ name: 'name' })] }))
  return reg
}

describe('logout when the session cannot be ended', () => {
  it('POST /api/users/logout answers 500 and keeps the cookie so the client can retry', async () => {
    const routes = createAuthRoutes(makeErrorPool(new Error('connection lost')), registry())
    const res = makeRes()
    await routes.get('/api/users/logout')!.POST!(makeReq('cms_session=sess-1'), res, {})
    expect(vi.mocked(res.writeHead).mock.calls[0]?.[0]).toBe(500)
    expect(res.headers['Set-Cookie']).toBeUndefined()
    expect(res.body).toContain('Logout failed')
  })

  it('POST /admin/logout answers 500 and keeps the cookie so the user can retry', async () => {
    const routes = createAdminRoutes(makeErrorPool(new Error('connection lost')), registry(), { requireAuth: false })
    const res = makeRes()
    await routes.get('/admin/logout')!.POST!(makeReq('cms_session=sess-1'), res, {})
    expect(vi.mocked(res.writeHead).mock.calls[0]?.[0]).toBe(500)
    expect(res.headers['Set-Cookie']).toBeUndefined()
    expect(res.body).toContain('Logout failed')
  })
})
