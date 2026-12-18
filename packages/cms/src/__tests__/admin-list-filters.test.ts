import { describe, it, expect, vi } from 'vitest'
import { createAdminRoutes } from '../admin/admin-routes.js'
import { createCollectionRegistry } from '../schema/registry.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'
import { makeMockPool, asReq, asRes } from './test-helpers.js'
import type { MockIncomingMessage, MockServerResponse } from './test-helpers.js'
import type { IncomingMessage, ServerResponse } from 'node:http'

// #388: the list route stripped `filter_` and queried a `status` column that does not
// exist (the column is `_status`), and handed the view filters keyed without the prefix,
// so the active filter was never marked and links dropped it.

function makeReq (url: string): IncomingMessage {
  const req: MockIncomingMessage = {
    method: 'GET',
    url,
    headers: { cookie: '' },
    on: vi.fn(() => req),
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

const posts = collection({
  slug: 'posts',
  fields: [
    field.text({ name: 'title', required: true }),
    field.select({ name: 'category', options: [{ label: 'News', value: 'news' }, { label: 'Blog', value: 'blog' }] })
  ],
  versions: { drafts: true }
})

const media = collection({
  slug: 'media',
  upload: true,
  fields: [field.text({ name: 'alt' })]
})

async function getList (url: string): Promise<{ readonly html: string, readonly sql: readonly string[], readonly params: readonly unknown[][] }> {
  const pool = makeMockPool([{ id: 'a1', title: 'Hello', category: 'news', _status: 'draft' }])
  const registry = createCollectionRegistry()
  registry.register(posts)
  registry.register(media)
  const routes = createAdminRoutes(pool, registry, { requireAuth: false })
  const slug = new URL(url, 'http://x').pathname
  const handler = routes.get(slug)?.GET
  if (!handler) throw new Error(`no route for ${slug}`)
  const res = makeRes()
  await handler(makeReq(url), res, {})
  const calls = vi.mocked(pool.sql.unsafe).mock.calls as unknown[][]
  return {
    html: res.body,
    sql: calls.map(c => String(c[0])),
    params: calls.map(c => (c[1] ?? []) as unknown[])
  }
}

describe('admin list filters (#388)', () => {
  it('filters on the _status column for ?filter_status=draft', async () => {
    const { sql, params } = await getList('/admin/posts?filter_status=draft')
    const listQuery = sql.findIndex(s => s.includes('FROM "posts"') && s.includes('"_status" ='))
    expect(listQuery).toBeGreaterThanOrEqual(0)
    expect(params[listQuery]).toContain('draft')
    expect(sql.some(s => s.includes('"status"'))).toBe(false)
  })

  it('marks the active status filter and keeps it in sort and pagination links', async () => {
    const { html } = await getList('/admin/posts?filter_status=draft')
    expect(html).toMatch(/filter_status=draft" class="filter-link filter-active">Draft/)
    const sortHref = /href="\?([^"]*sort=title[^"]*)"/.exec(html)?.[1] ?? ''
    expect(sortHref).toContain('filter_status=draft')
    expect(html).not.toMatch(/[?&]status=draft/)
  })

  it('marks the selected option of a select filter', async () => {
    const { html, sql } = await getList('/admin/posts?filter_category=blog')
    expect(html).toContain('<option value="blog" selected>')
    expect(sql.some(s => s.includes('"category" ='))).toBe(true)
  })

  it('ignores a filter on a field the collection does not have instead of failing the query', async () => {
    const { html, sql } = await getList('/admin/posts?filter_nope=1')
    expect(sql.some(s => s.includes('nope'))).toBe(false)
    expect(html).toContain('Hello')
  })

  it('renders the grid for ?view=grid on an upload collection', async () => {
    const { html } = await getList('/admin/media?view=grid')
    expect(html).toContain('grid-view')
    expect(html).toContain('view-toggle-btn view-toggle-active">Grid')
  })

  it('keeps the table for ?view=grid on a collection without uploads', async () => {
    const { html } = await getList('/admin/posts?view=grid')
    expect(html).not.toContain('grid-view')
    expect(html).toContain('<table>')
  })

  it('keeps the grid in pagination links', async () => {
    const pool = makeMockPool([{ id: 'a1', alt: 'x', count: 60 }])
    const registry = createCollectionRegistry()
    registry.register(media)
    const routes = createAdminRoutes(pool, registry, { requireAuth: false })
    const res = makeRes()
    await routes.get('/admin/media')!.GET!(makeReq('/admin/media?view=grid'), res, {})
    expect(res.body).toMatch(/href="\?[^"]*view=grid[^"]*page=2/)
  })
})
