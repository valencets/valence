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
import type { DbPool } from '@valencets/db'

// The admin edit form had no input for publish_at, so an editor could not
// schedule a draft at all.

function makePosts (drafts: boolean): CollectionConfig {
  return collection({
    slug: 'posts',
    labels: { singular: 'Post', plural: 'Posts' },
    ...(drafts ? { versions: { drafts: true } } : {}),
    fields: [field.text({ name: 'title', required: true })]
  })
}

function makeReq (url: string, body: string): IncomingMessage {
  const req: MockIncomingMessage = {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    url,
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

type Res = ServerResponse & { writeHead: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; setHeader: ReturnType<typeof vi.fn>; body: string }

function makeRes (): Res {
  const res: MockServerResponse = {
    writeHead: vi.fn(),
    end: vi.fn((data?: string) => { res.body = data ?? '' }),
    setHeader: vi.fn(),
    body: '',
    statusCode: 200
  }
  return asRes<Res>(res)
}

async function csrfToken (routes: ReturnType<typeof createAdminRoutes>): Promise<string> {
  const getReq: MockIncomingMessage = { headers: {}, url: '/admin/posts/new', method: 'GET', on: vi.fn(), removeAllListeners: vi.fn() }
  const res = makeRes()
  await routes.get('/admin/posts/new')!.GET!(asReq(getReq), res, {})
  return /name="_csrf" value="([^"]+)"/.exec(res.body)?.[1] ?? ''
}

function setup (rows: readonly Record<string, string | number | null>[] = [{ id: 'abc', title: 'T', _status: 'draft' }]) {
  const registry = createCollectionRegistry()
  registry.register(makePosts(true))
  const pool = makeMockPool(rows)
  const routes = createAdminRoutes(pool, registry, { requireAuth: false })
  return { pool, routes }
}

function statusOf (res: Res): unknown {
  return res.writeHead.mock.calls[0]?.[0]
}

function writes (pool: DbPool): unknown[][] {
  return (vi.mocked(pool.sql.unsafe).mock.calls as unknown[][]).filter(c => /^(INSERT|UPDATE)/.test(String(c[0])))
}

function form (fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString()
}

describe('admin edit form: publish_at input', () => {
  it('a new document on a drafts collection gets a UTC publish time input', () => {
    const html = renderEditView(makePosts(true), null, 'tok')
    expect(html).toMatch(/<input[^>]*type="datetime-local"[^>]*name="publish_at"/)
    expect(html).toContain('UTC')
  })

  it('a scheduled draft shows its time in the input and the status badge', () => {
    const html = renderEditView(makePosts(true), { id: 'abc', title: 'T', _status: 'draft', publish_at: new Date('2099-01-01T09:00:00Z') }, 'tok')
    expect(html).toMatch(/name="publish_at"[^>]*value="2099-01-01T09:00"/)
    expect(html).toMatch(/status-badge[^>]*>[^<]*Scheduled[^<]*2099-01-01 09:00 UTC/)
  })

  it('a published document has no publish time input', () => {
    const html = renderEditView(makePosts(true), { id: 'abc', title: 'T', _status: 'published' }, 'tok')
    expect(html).not.toContain('name="publish_at"')
  })

  it('a collection without drafts has no publish time input', () => {
    const html = renderEditView(makePosts(false), null, 'tok')
    expect(html).not.toContain('name="publish_at"')
  })
})

describe('admin edit form: saving publish_at', () => {
  it('Save Draft on a new document stores the schedule, read as UTC', async () => {
    const { pool, routes } = setup()
    const token = await csrfToken(routes)
    const res = makeRes()
    await routes.get('/admin/posts/new')!.POST!(makeReq('/admin/posts/new', form({ _csrf: token, _action: 'draft', title: 'Later', publish_at: '2099-01-01T09:00' })), res, {})

    expect(statusOf(res)).toBe(302)
    const insert = writes(pool).find(c => String(c[0]).startsWith('INSERT'))
    expect(String(insert?.[0])).toContain('"publish_at"')
    expect(insert?.[1]).toEqual(expect.arrayContaining(['2099-01-01T09:00:00.000Z', 'draft']))
  })

  it('Save Draft on an existing draft stores the schedule', async () => {
    const { pool, routes } = setup()
    const token = await csrfToken(routes)
    const res = makeRes()
    await routes.get('/admin/posts/:id/edit')!.POST!(makeReq('/admin/posts/abc/edit', form({ _csrf: token, _action: 'draft', title: 'T', publish_at: '2099-01-01T09:00' })), res, { id: 'abc' })

    expect(statusOf(res)).toBe(302)
    const update = writes(pool).find(c => String(c[0]).startsWith('UPDATE'))
    expect(String(update?.[0])).toContain('"publish_at"')
    expect(update?.[1]).toEqual(expect.arrayContaining(['2099-01-01T09:00:00.000Z']))
  })

  it('Save Draft with the input cleared cancels the schedule', async () => {
    const { pool, routes } = setup()
    const token = await csrfToken(routes)
    const res = makeRes()
    await routes.get('/admin/posts/:id/edit')!.POST!(makeReq('/admin/posts/abc/edit', form({ _csrf: token, _action: 'draft', title: 'T', publish_at: '' })), res, { id: 'abc' })

    expect(statusOf(res)).toBe(302)
    const update = writes(pool).find(c => String(c[0]).startsWith('UPDATE'))
    expect(String(update?.[0])).toContain('"publish_at"')
    expect(update?.[1]).toEqual(expect.arrayContaining([null]))
  })

  it('Publish with a time set is refused, so a schedule never goes live early by a misclick', async () => {
    const { pool, routes } = setup()
    const token = await csrfToken(routes)
    const res = makeRes()
    await routes.get('/admin/posts/:id/edit')!.POST!(makeReq('/admin/posts/abc/edit', form({ _csrf: token, _action: 'publish', title: 'T', publish_at: '2099-01-01T09:00' })), res, { id: 'abc' })

    expect(statusOf(res)).toBe(400)
    expect(res.body).toContain('publish_at')
    expect(res.body).toMatch(/name="publish_at"[^>]*value="2099-01-01T09:00"/)
    expect(writes(pool)).toHaveLength(0)
  })

  it('a time in the past is refused', async () => {
    const { pool, routes } = setup()
    const token = await csrfToken(routes)
    const res = makeRes()
    await routes.get('/admin/posts/new')!.POST!(makeReq('/admin/posts/new', form({ _csrf: token, _action: 'draft', title: 'Old', publish_at: '2000-01-01T09:00' })), res, {})

    expect(statusOf(res)).toBe(400)
    expect(res.body).toContain('future')
    expect(writes(pool)).toHaveLength(0)
  })

  it('Save Draft keeps a schedule that has passed when the form sends it back unchanged', async () => {
    const { pool, routes } = setup([{ id: 'abc', title: 'T', _status: 'draft', publish_at: '2000-01-01T09:00:30.000Z' }])
    const token = await csrfToken(routes)
    const res = makeRes()
    await routes.get('/admin/posts/:id/edit')!.POST!(makeReq('/admin/posts/abc/edit', form({ _csrf: token, _action: 'draft', title: 'T2', publish_at: '2000-01-01T09:00' })), res, { id: 'abc' })

    expect(statusOf(res)).toBe(302)
    const update = writes(pool).find(c => String(c[0]).startsWith('UPDATE'))
    expect(update?.[1]).toEqual(expect.arrayContaining(['T2', '2000-01-01T09:00:30.000Z']))
  })

  it('Save Draft still refuses a past time the editor changed', async () => {
    const { pool, routes } = setup([{ id: 'abc', title: 'T', _status: 'draft', publish_at: '2000-01-01T09:00:30.000Z' }])
    const token = await csrfToken(routes)
    const res = makeRes()
    await routes.get('/admin/posts/:id/edit')!.POST!(makeReq('/admin/posts/abc/edit', form({ _csrf: token, _action: 'draft', title: 'T2', publish_at: '2000-01-02T09:00' })), res, { id: 'abc' })

    expect(statusOf(res)).toBe(400)
    expect(writes(pool)).toHaveLength(0)
  })

  it('a bad CSRF token changes nothing', async () => {
    const { pool, routes } = setup()
    const res = makeRes()
    await routes.get('/admin/posts/:id/edit')!.POST!(makeReq('/admin/posts/abc/edit', form({ _csrf: 'forged', _action: 'draft', title: 'T', publish_at: '2099-01-01T09:00' })), res, { id: 'abc' })

    expect(statusOf(res)).toBe(403)
    expect(writes(pool)).toHaveLength(0)
  })

  it('autosave never writes publish_at, which skips its checks', async () => {
    const { pool, routes } = setup()
    const token = await csrfToken(routes)
    const res = makeRes()
    await routes.get('/admin/posts/:id/autosave')!.POST!(makeReq('/admin/posts/abc/autosave', form({ _csrf: token, title: 'T', publish_at: '2000-01-01T09:00' })), res, { id: 'abc' })

    const update = writes(pool).find(c => String(c[0]).startsWith('UPDATE'))
    expect(String(update?.[0])).not.toContain('publish_at')
  })
})
