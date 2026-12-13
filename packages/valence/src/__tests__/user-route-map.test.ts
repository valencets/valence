import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'

const { existsSyncMock, readFileSyncMock } = vi.hoisted(() => ({
  existsSyncMock: vi.fn(),
  readFileSyncMock: vi.fn()
}))

vi.mock('node:fs', () => ({
  existsSync: existsSyncMock,
  readFileSync: readFileSyncMock
}))

import { buildUserRouteMap } from '../route-generator.js'
import type { RouteConfig, LoaderContext, LoaderResult, ActionContext, ActionResult } from '../define-config.js'
import type { DbPool } from '@valencets/db'
import type { CmsInstance } from '@valencets/cms'
import type { StoreHydrator } from '../store-wiring.js'

const makeRes = (): ServerResponse => {
  const res = {
    writeHead: vi.fn(),
    end: vi.fn(),
    getHeader: vi.fn(),
    setHeader: vi.fn()
  }
  return res as unknown as ServerResponse
}

const makeReq = (overrides: Partial<{ headers: Record<string, string>, method: string, url: string }> = {}): IncomingMessage => {
  return {
    headers: {},
    method: 'GET',
    url: '/',
    ...overrides
  } as unknown as IncomingMessage
}

const pool = {} as DbPool
const cms = {} as CmsInstance

describe('buildUserRouteMap', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    existsSyncMock.mockReturnValue(false)
    readFileSyncMock.mockReturnValue('')
  })

  it('returns empty map for empty routes array', () => {
    const map = buildUserRouteMap([], '/fake/dir', pool, cms)
    expect(map.size).toBe(0)
  })

  it('returns empty map for undefined routes', () => {
    const map = buildUserRouteMap(undefined, '/fake/dir', pool, cms)
    expect(map.size).toBe(0)
  })

  it('registers a handler-based route at the correct path', () => {
    const handler = vi.fn()
    const routes: readonly RouteConfig[] = [
      { path: '/about', method: 'GET', handler }
    ]
    const map = buildUserRouteMap(routes, '/fake/dir', pool, cms)
    expect(map.has('/about')).toBe(true)
    expect(map.get('/about')?.has('GET')).toBe(true)
  })

  it('calls the custom handler directly for handler-based routes', async () => {
    const handler = vi.fn()
    const routes: readonly RouteConfig[] = [
      { path: '/about', method: 'GET', handler }
    ]
    const map = buildUserRouteMap(routes, '/fake/dir', pool, cms)
    const h = map.get('/about')?.get('GET')
    const req = makeReq()
    const res = makeRes()
    await h?.(req, res, {})
    expect(handler).toHaveBeenCalledWith(req, res, {})
  })

  it('defaults to GET when route has no method specified', () => {
    const loader = async (_ctx: LoaderContext): Promise<LoaderResult> => ({ data: {} })
    const routes: readonly RouteConfig[] = [
      { path: '/blog', loader }
    ]
    const map = buildUserRouteMap(routes, '/fake/dir', pool, cms)
    expect(map.get('/blog')?.has('GET')).toBe(true)
  })

  it('calls the loader and embeds data in HTML response', async () => {
    const loader = async (_ctx: LoaderContext): Promise<LoaderResult> => ({
      data: { posts: [] }
    })
    const routes: readonly RouteConfig[] = [
      { path: '/blog', loader }
    ]
    const map = buildUserRouteMap(routes, '/nonexistent/fake/dir', pool, cms)
    const h = map.get('/blog')?.get('GET')
    const req = makeReq()
    const res = makeRes()
    await h?.(req, res, {})
    const body = (res.end as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string
    expect(body).toContain('data-val-loader')
    expect(body).toContain('"posts"')
  })

  it('passes params to the loader context', async () => {
    const receivedParams: Record<string, string>[] = []
    const loader = async (ctx: LoaderContext): Promise<LoaderResult> => {
      receivedParams.push(ctx.params)
      return { data: {} }
    }
    const routes: readonly RouteConfig[] = [
      { path: '/posts/:id', loader }
    ]
    const map = buildUserRouteMap(routes, '/nonexistent/fake/dir', pool, cms)
    const h = map.get('/posts/:id')?.get('GET')
    const req = makeReq()
    const res = makeRes()
    await h?.(req, res, { id: '123' })
    expect(receivedParams[0]?.['id']).toBe('123')
  })

  it('passes query string to the loader context', async () => {
    const receivedQuery: URLSearchParams[] = []
    const loader = async (ctx: LoaderContext): Promise<LoaderResult> => {
      receivedQuery.push(ctx.query)
      return { data: {} }
    }
    const routes: readonly RouteConfig[] = [
      { path: '/blog', loader }
    ]
    const map = buildUserRouteMap(routes, '/nonexistent/fake/dir', pool, cms)
    const h = map.get('/blog')?.get('GET')
    const req = makeReq({ url: '/blog?page=3' })
    const res = makeRes()
    await h?.(req, res, {})
    expect(receivedQuery[0]?.get('page')).toBe('3')
  })

  it('sends 302 redirect when loader returns redirect', async () => {
    const loader = async (_ctx: LoaderContext): Promise<LoaderResult> => ({
      redirect: '/login'
    })
    const routes: readonly RouteConfig[] = [
      { path: '/protected', loader }
    ]
    const map = buildUserRouteMap(routes, '/nonexistent/fake/dir', pool, cms)
    const h = map.get('/protected')?.get('GET')
    const req = makeReq()
    const res = makeRes()
    await h?.(req, res, {})
    expect(res.writeHead).toHaveBeenCalledWith(302, expect.objectContaining({ Location: '/login' }))
    expect(res.end).toHaveBeenCalled()
  })

  it('merges custom loader headers into standard responses', async () => {
    const loader = async (_ctx: LoaderContext): Promise<LoaderResult> => ({
      data: { posts: [] },
      headers: { 'Cache-Control': 'no-store', 'X-Trace-Id': 'abc123' }
    })
    const routes: readonly RouteConfig[] = [
      { path: '/blog', loader }
    ]
    const map = buildUserRouteMap(routes, '/nonexistent/fake/dir', pool, cms)
    const h = map.get('/blog')?.get('GET')
    const req = makeReq()
    const res = makeRes()
    await h?.(req, res, {})
    expect(res.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({
      'Content-Type': expect.stringContaining('text/html'),
      'Cache-Control': 'no-store',
      'X-Trace-Id': 'abc123'
    }))
  })

  it('merges custom loader headers into redirect responses while keeping Location authoritative', async () => {
    const loader = async (_ctx: LoaderContext): Promise<LoaderResult> => ({
      redirect: '/login',
      headers: { 'Cache-Control': 'no-store', Location: '/wrong' }
    })
    const routes: readonly RouteConfig[] = [
      { path: '/protected', loader }
    ]
    const map = buildUserRouteMap(routes, '/nonexistent/fake/dir', pool, cms)
    const h = map.get('/protected')?.get('GET')
    const req = makeReq()
    const res = makeRes()
    await h?.(req, res, {})
    expect(res.writeHead).toHaveBeenCalledWith(302, expect.objectContaining({
      Location: '/login',
      'Cache-Control': 'no-store'
    }))
  })

  it('sends custom status code when loader returns status', async () => {
    const loader = async (_ctx: LoaderContext): Promise<LoaderResult> => ({
      status: 403,
      data: { error: 'forbidden' }
    })
    const routes: readonly RouteConfig[] = [
      { path: '/secret', loader }
    ]
    const map = buildUserRouteMap(routes, '/nonexistent/fake/dir', pool, cms)
    const h = map.get('/secret')?.get('GET')
    const req = makeReq()
    const res = makeRes()
    await h?.(req, res, {})
    const body = (res.end as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string
    expect(body).toContain('"error"')
    expect(body).toContain('"forbidden"')
  })

  it('sends 500 when loader fails', async () => {
    const loader = async (_ctx: LoaderContext): Promise<LoaderResult> => {
      // Intentional test-only throw to verify server error handling on loader failure.
      throw new Error('DB down')
    }
    const routes: readonly RouteConfig[] = [
      { path: '/blog', loader }
    ]
    const map = buildUserRouteMap(routes, '/nonexistent/fake/dir', pool, cms)
    const h = map.get('/blog')?.get('GET')
    const req = makeReq()
    const res = makeRes()
    await h?.(req, res, {})
    expect(res.writeHead).toHaveBeenCalledWith(500, expect.any(Object))
  })

  it('registers POST handler for routes with action', () => {
    const action = async (_ctx: ActionContext): Promise<ActionResult> => ({ redirect: '/done' })
    const routes: readonly RouteConfig[] = [
      { path: '/contact', action }
    ]
    const map = buildUserRouteMap(routes, '/fake/dir', pool, cms)
    expect(map.get('/contact')?.has('POST')).toBe(true)
  })

  it('registers action routes with their explicit method', () => {
    const action = async (_ctx: ActionContext): Promise<ActionResult> => ({ redirect: '/done' })
    const routes: readonly RouteConfig[] = [
      { path: '/contact', method: 'PUT', action }
    ]
    const map = buildUserRouteMap(routes, '/fake/dir', pool, cms)
    expect(map.get('/contact')?.has('PUT')).toBe(true)
    expect(map.get('/contact')?.has('POST')).toBe(false)
  })

  it('defaults action routes to POST when method is omitted', () => {
    const action = async (_ctx: ActionContext): Promise<ActionResult> => ({ redirect: '/done' })
    const routes: readonly RouteConfig[] = [
      { path: '/contact', action }
    ]
    const map = buildUserRouteMap(routes, '/fake/dir', pool, cms)
    expect(map.get('/contact')?.has('POST')).toBe(true)
  })

  it('registers both GET (loader) and POST (action) for same path', () => {
    const loader = async (_ctx: LoaderContext): Promise<LoaderResult> => ({ data: {} })
    const action = async (_ctx: ActionContext): Promise<ActionResult> => ({ redirect: '/done' })
    const routes: readonly RouteConfig[] = [
      { path: '/contact', loader, action }
    ]
    const map = buildUserRouteMap(routes, '/fake/dir', pool, cms)
    expect(map.get('/contact')?.has('GET')).toBe(true)
    expect(map.get('/contact')?.has('POST')).toBe(true)
  })

  it('preserves the loader when a GET action would overwrite its handler', async () => {
    const loader = async (_ctx: LoaderContext): Promise<LoaderResult> => ({ data: {} })
    const action = async (_ctx: ActionContext): Promise<ActionResult> => ({ redirect: '/done' })
    const routes: readonly RouteConfig[] = [
      { path: '/contact', method: 'GET', loader, action }
    ]
    const map = buildUserRouteMap(routes, '/fake/dir', pool, cms)
    const h = map.get('/contact')?.get('GET')
    const req = makeReq()
    const res = makeRes()

    await h?.(req, res, {})

    const body = (res.end as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string
    expect(body).toContain('data-val-loader')
    expect(body).not.toContain('/done')
  })

  it('falls back safely when template resolution sees traversal-shaped route paths', async () => {
    const loader = async (_ctx: LoaderContext): Promise<LoaderResult> => ({ data: {} })
    const routes: readonly RouteConfig[] = [
      { path: '/../../../etc/passwd', loader }
    ]
    const map = buildUserRouteMap(routes, '/project', pool, cms)
    const h = map.get('/../../../etc/passwd')?.get('GET')
    const req = makeReq()
    const res = makeRes()

    await h?.(req, res, {})

    expect(existsSyncMock).not.toHaveBeenCalled()
    expect(readFileSyncMock).not.toHaveBeenCalled()
    expect(res.end).toHaveBeenCalledWith(expect.stringContaining('data-val-loader'))
  })

  it('resolves multi-segment static routes to nested index templates', async () => {
    existsSyncMock.mockImplementation((path: unknown) =>
      typeof path === 'string' && path.endsWith('/src/pages/blog/archive/ui/index.html')
    )
    readFileSyncMock.mockReturnValue('<html><body>archive</body></html>')

    const loader = async (_ctx: LoaderContext): Promise<LoaderResult> => ({ data: { archive: true } })
    const routes: readonly RouteConfig[] = [
      { path: '/blog/archive', loader }
    ]
    const map = buildUserRouteMap(routes, '/project', pool, cms)
    const h = map.get('/blog/archive')?.get('GET')
    const req = makeReq()
    const res = makeRes()
    await h?.(req, res, {})

    expect(readFileSyncMock).toHaveBeenCalledWith('/project/src/pages/blog/archive/ui/index.html', 'utf-8')
    expect(res.end).toHaveBeenCalledWith(expect.stringContaining('archive'))
  })

  it('resolves mixed static and param routes to nested detail templates', async () => {
    existsSyncMock.mockImplementation((path: unknown) =>
      typeof path === 'string' && path.endsWith('/src/pages/docs/history/ui/detail.html')
    )
    readFileSyncMock.mockReturnValue('<html><body>history</body></html>')

    const loader = async (_ctx: LoaderContext): Promise<LoaderResult> => ({ data: { ok: true } })
    const routes: readonly RouteConfig[] = [
      { path: '/docs/:id/history', loader }
    ]
    const map = buildUserRouteMap(routes, '/project', pool, cms)
    const h = map.get('/docs/:id/history')?.get('GET')
    const req = makeReq()
    const res = makeRes()
    await h?.(req, res, { id: '42' })

    expect(readFileSyncMock).toHaveBeenCalledWith('/project/src/pages/docs/history/ui/detail.html', 'utf-8')
    expect(res.end).toHaveBeenCalledWith(expect.stringContaining('history'))
  })

  describe('readStoreState on loader and action contexts', () => {
    const makeHydrator = (state: Record<string, unknown> | null): StoreHydrator & { readState: ReturnType<typeof vi.fn> } => {
      const hydrate = vi.fn(async (_req: IncomingMessage, _res: ServerResponse, html: string) => html)
      return Object.assign(hydrate, { readState: vi.fn(async () => state) }) as unknown as StoreHydrator & { readState: ReturnType<typeof vi.fn> }
    }

    const streamReq = (body: string): IncomingMessage => {
      const req = makeReq({ method: 'POST' })
      Object.assign(req, {
        on: (event: string, cb: (chunk?: Buffer) => void) => {
          if (event === 'data') cb(Buffer.from(body))
          if (event === 'end') cb()
          return req
        }
      })
      return req
    }

    it('lets a loader read store state for the current caller', async () => {
      const hydrator = makeHydrator({ count: 2 })
      const seen: unknown[] = []
      const loader = async (ctx: LoaderContext): Promise<LoaderResult> => {
        seen.push(await ctx.readStoreState('counter'))
        return { data: {} }
      }
      const map = buildUserRouteMap([{ path: '/cart', loader }], '/nonexistent/fake/dir', pool, cms, hydrator)
      const req = makeReq()
      const res = makeRes()
      await map.get('/cart')?.get('GET')?.(req, res, {})
      expect(seen).toEqual([{ count: 2 }])
      expect(hydrator.readState).toHaveBeenCalledWith('counter', req, res)
    })

    it('answers null in a loader when the app has no stores', async () => {
      const seen: unknown[] = []
      const loader = async (ctx: LoaderContext): Promise<LoaderResult> => {
        seen.push(await ctx.readStoreState('counter'))
        return { data: {} }
      }
      const map = buildUserRouteMap([{ path: '/cart', loader }], '/nonexistent/fake/dir', pool, cms)
      await map.get('/cart')?.get('GET')?.(makeReq(), makeRes(), {})
      expect(seen).toEqual([null])
    })

    it('lets an action read store state for the current caller', async () => {
      const hydrator = makeHydrator({ count: 5 })
      const seen: unknown[] = []
      const action = async (ctx: ActionContext): Promise<ActionResult> => {
        seen.push(await ctx.readStoreState('counter'))
        return { redirect: '/done' }
      }
      const map = buildUserRouteMap([{ path: '/cart', action }], '/nonexistent/fake/dir', pool, cms, hydrator)
      const req = streamReq('a=1')
      const res = makeRes()
      await map.get('/cart')?.get('POST')?.(req, res, {})
      expect(seen).toEqual([{ count: 5 }])
      expect(hydrator.readState).toHaveBeenCalledWith('counter', req, res)
    })
  })
})
