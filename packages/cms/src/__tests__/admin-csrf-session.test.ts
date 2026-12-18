import { describe, it, expect, vi, afterEach } from 'vitest'
import { createAdminRoutes } from '../admin/admin-routes.js'
import { createCollectionRegistry } from '../schema/registry.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'
import { makeMockPool, asReq, asRes } from './test-helpers.js'
import type { MockIncomingMessage, MockServerResponse } from './test-helpers.js'
import type { ServerResponse } from 'node:http'

// Admin CSRF tokens must belong to the session that loaded the page. A token anyone can get
// (the login page hands one out without a session) or one from another browser must not
// authorize a write in this session.

const SESSION_A = '11111111-1111-4111-8111-111111111111'
const SESSION_B = '22222222-2222-4222-8222-222222222222'
const ONE_HOUR_MS = 3_600_000

type Routes = ReturnType<typeof createAdminRoutes>
type MockRes = ServerResponse & { writeHead: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; setHeader: ReturnType<typeof vi.fn> }

function cookieFor (sessionId: string | undefined): string {
  return sessionId === undefined ? '' : `cms_session=${sessionId}`
}

function postReq (url: string, body: string, sessionId?: string): ReturnType<typeof asReq> {
  const req: MockIncomingMessage = {
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieFor(sessionId) },
    url,
    method: 'POST',
    socket: { remoteAddress: '127.0.0.1' },
    on: vi.fn((event: string, cb: (data?: Buffer) => void) => {
      if (event === 'data') cb(Buffer.from(body))
      if (event === 'end') cb()
      return req
    }),
    removeAllListeners: vi.fn(() => req)
  }
  return asReq(req)
}

function makeRes (): MockRes {
  const res: MockServerResponse = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn(), body: '', statusCode: 200 }
  return asRes<{ writeHead: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; setHeader: ReturnType<typeof vi.fn> }>(res)
}

function statusOf (res: MockRes): number | undefined {
  return res.writeHead.mock.calls[0]?.[0] as number | undefined
}

async function pageToken (routes: Routes, path: string, ctx: Record<string, string>, sessionId?: string): Promise<string> {
  const url = path.replace(':id', ctx.id ?? '')
  const getReq: MockIncomingMessage = { headers: { cookie: cookieFor(sessionId) }, url, method: 'GET', on: vi.fn(), removeAllListeners: vi.fn() }
  let html = ''
  const getRes: MockServerResponse = {
    writeHead: vi.fn(),
    end: vi.fn((data: string) => { html = data }),
    setHeader: vi.fn(),
    body: '',
    statusCode: 200
  }
  await routes.get(path)!.GET!(asReq(getReq), asRes(getRes), ctx)
  const match = html.match(/name="_csrf" value="([^"]+)"/)
  expect(match, `no _csrf input on ${url}`).not.toBeNull()
  return encodeURIComponent(match![1]!)
}

function setup (requireAuth = true): Routes {
  const registry = createCollectionRegistry()
  registry.register(collection({
    slug: 'posts',
    labels: { singular: 'Post', plural: 'Posts' },
    fields: [
      field.text({ name: 'title', required: true }),
      field.slug({ name: 'slug' })
    ],
    versions: { drafts: true }
  }))
  // One row answers every query: the session lookup (valid, unexpired) and the post itself,
  // a draft, since autosave refuses a published document with 409.
  const pool = makeMockPool([{ id: 'abc', user_id: 'u1', expires_at: '2999-01-01', title: 'Hello', slug: 'hello', _status: 'draft' }])
  return createAdminRoutes(pool, registry, { requireAuth })
}

async function deletePost (routes: Routes, token: string, sessionId: string): Promise<number | undefined> {
  const res = makeRes()
  await routes.get('/admin/posts/:id/delete')!.POST!(postReq('/admin/posts/abc/delete', `_csrf=${token}`, sessionId), res, { id: 'abc' })
  return statusOf(res)
}

async function autosave (routes: Routes, token: string, sessionId: string): Promise<number | undefined> {
  const res = makeRes()
  await routes.get('/admin/posts/:id/autosave')!.POST!(postReq('/admin/posts/abc/autosave', `_csrf=${token}&title=Hello+again&slug=hello`, sessionId), res, { id: 'abc' })
  return statusOf(res)
}

afterEach(() => {
  vi.useRealTimers()
})

describe('admin CSRF tokens are bound to the session that loaded the page', () => {
  it('refuses a login-page token for a delete', async () => {
    const routes = setup()
    const token = await pageToken(routes, '/admin/login', {})
    expect(await deletePost(routes, token, SESSION_A)).toBe(403)
  })

  it('refuses a login-page token fetched by a signed-in browser', async () => {
    const routes = setup()
    const token = await pageToken(routes, '/admin/login', {}, SESSION_A)
    expect(await deletePost(routes, token, SESSION_A)).toBe(403)
  })

  it("refuses another session's token, and does not use it up", async () => {
    const routes = setup()
    const tokenOfB = await pageToken(routes, '/admin/posts/new', {}, SESSION_B)
    expect(await deletePost(routes, tokenOfB, SESSION_A)).toBe(403)
    expect(await deletePost(routes, tokenOfB, SESSION_B)).toBe(302)
  })

  it("accepts the session's own token once", async () => {
    const routes = setup()
    const token = await pageToken(routes, '/admin/posts/new', {}, SESSION_A)
    expect(await deletePost(routes, token, SESSION_A)).toBe(302)
    expect(await deletePost(routes, token, SESSION_A)).toBe(403)
  })

  it('refuses a token from a page loaded without a session once a session is used', async () => {
    // requireAuth: false serves pages to anyone; a token from a cookieless page load must
    // still not authorize a write that arrives with a session cookie
    const routes = setup(false)
    const token = await pageToken(routes, '/admin/posts/new', {})
    expect(await deletePost(routes, token, SESSION_A)).toBe(403)
  })

  it('refuses an admin page token on the login form', async () => {
    const routes = setup()
    const token = await pageToken(routes, '/admin/posts/new', {}, SESSION_A)
    const res = makeRes()
    await routes.get('/admin/login')!.POST!(postReq('/admin/login', `_csrf=${token}&email=a%40b.c&password=x`), res, {})
    expect(statusOf(res)).toBe(403)
  })
})

describe('autosave and the session-bound page token', () => {
  it('reuses the page token for repeated autosaves in its own session', async () => {
    const routes = setup()
    const token = await pageToken(routes, '/admin/posts/:id/edit', { id: 'abc' }, SESSION_A)
    expect(await autosave(routes, token, SESSION_A)).toBe(200)
    expect(await autosave(routes, token, SESSION_A)).toBe(200)
  })

  it("refuses another session's page token", async () => {
    const routes = setup()
    const tokenOfB = await pageToken(routes, '/admin/posts/:id/edit', { id: 'abc' }, SESSION_B)
    expect(await autosave(routes, tokenOfB, SESSION_A)).toBe(403)
  })

  it('refuses a login-page token', async () => {
    const routes = setup()
    const token = await pageToken(routes, '/admin/login', {})
    expect(await autosave(routes, token, SESSION_A)).toBe(403)
  })

  it('refuses the page token once Publish has used it', async () => {
    const routes = setup()
    const token = await pageToken(routes, '/admin/posts/:id/edit', { id: 'abc' }, SESSION_A)
    expect(await autosave(routes, token, SESSION_A)).toBe(200)
    const publish = makeRes()
    await routes.get('/admin/posts/:id/edit')!.POST!(postReq('/admin/posts/abc/edit', `_csrf=${token}&_action=publish&title=Hello&slug=hello`, SESSION_A), publish, { id: 'abc' })
    expect(statusOf(publish)).toBe(302)
    expect(await autosave(routes, token, SESSION_A)).toBe(403)
  })

  it('refuses the page token an hour after the page loaded', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-15T12:00:00Z'))
    const routes = setup()
    const token = await pageToken(routes, '/admin/posts/:id/edit', { id: 'abc' }, SESSION_A)
    vi.setSystemTime(new Date(Date.now() + ONE_HOUR_MS - 1000))
    expect(await autosave(routes, token, SESSION_A)).toBe(200)
    vi.setSystemTime(new Date(Date.now() + 2000))
    expect(await autosave(routes, token, SESSION_A)).toBe(403)
  })
})

describe('the token store stays bounded', () => {
  it('keeps a bounded number of login-page tokens: the oldest is dropped, the newest works', async () => {
    const routes = setup()
    const first = await pageToken(routes, '/admin/login', {})
    for (let i = 0; i < 1_100; i++) await pageToken(routes, '/admin/login', {})
    const newest = await pageToken(routes, '/admin/login', {})

    const stale = makeRes()
    await routes.get('/admin/login')!.POST!(postReq('/admin/login', `_csrf=${first}&email=&password=`), stale, {})
    expect(statusOf(stale)).toBe(403)

    const fresh = makeRes()
    await routes.get('/admin/login')!.POST!(postReq('/admin/login', `_csrf=${newest}&email=&password=`), fresh, {})
    // Past the CSRF check, the empty credentials are what is refused
    expect(statusOf(fresh)).toBe(400)
  })

  it("does not let a flood of login-page loads push out a signed-in editor's token", async () => {
    const routes = setup()
    const token = await pageToken(routes, '/admin/posts/new', {}, SESSION_A)
    for (let i = 0; i < 1_100; i++) await pageToken(routes, '/admin/login', {})
    expect(await deletePost(routes, token, SESSION_A)).toBe(302)
  })
})
