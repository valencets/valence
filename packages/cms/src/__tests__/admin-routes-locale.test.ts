import { describe, it, expect, vi } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { buildCms } from '../config/cms-config.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'
import { makeMockPool, makeSequentialPool } from './test-helpers.js'
import type { DbPool } from '@valencets/db'

// buildCms never handed its localization setting to the admin, so a localized collection
// had no locale selector or tabs and its saves overwrote every translation.

const pages = collection({
  slug: 'pages',
  fields: [
    field.text({ name: 'title', required: true, localized: true }),
    field.text({ name: 'slug', required: true })
  ]
})

const localization = {
  defaultLocale: 'en',
  locales: [{ code: 'en', label: 'English' }, { code: 'es', label: 'Español' }]
}

function adminRoutes (pool: DbPool): ReturnType<typeof buildCmsValue>['adminRoutes'] {
  return buildCmsValue(pool).adminRoutes
}

function buildCmsValue (pool: DbPool) {
  const built = buildCms({ db: pool, secret: 'test-secret', collections: [pages], requireAuth: false, localization })
  if (built.isErr()) throw new Error(built.error.message)
  return built.value
}

interface Captured {
  readonly res: ServerResponse
  readonly body: () => string
  readonly status: () => number | undefined
  readonly location: () => string | undefined
}

function capture (): Captured {
  const writes: string[] = []
  let status: number | undefined
  let location: string | undefined
  const res = {
    writeHead: vi.fn((code: number, headers?: Record<string, string>) => {
      status = code
      location = headers?.Location ?? location
    }),
    end: vi.fn((data?: string) => { if (data) writes.push(data) }),
    setHeader: vi.fn(),
    getHeader: vi.fn()
  }
  return {
    res: res as unknown as ServerResponse,
    body: () => writes.join(''),
    status: () => status,
    location: () => location
  }
}

function getReq (url: string): IncomingMessage {
  return Object.assign(Readable.from([]), { url, method: 'GET', headers: { cookie: '' } }) as unknown as IncomingMessage
}

function postReq (url: string, body: string): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(body)]), {
    url,
    method: 'POST',
    headers: { cookie: '', 'content-type': 'application/x-www-form-urlencoded' },
    socket: { remoteAddress: '127.0.0.1' }
  }) as unknown as IncomingMessage
}

function csrfFrom (html: string): string {
  return /name="_csrf" value="([^"]+)"/.exec(html)?.[1] ?? ''
}

function allSql (pool: DbPool): string {
  const unsafe = (pool.sql as unknown as { unsafe: { mock: { calls: Array<[string]> } } }).unsafe
  return unsafe.mock.calls.map(call => call[0]).join('\n')
}

describe('admin localization (buildCms → admin routes)', () => {
  it('the list shows the locale selector with the requested locale selected', async () => {
    const pool = makeMockPool([{ id: '1', title: 'Hola', slug: 'hello' }])
    const out = capture()
    await adminRoutes(pool).get('/admin/pages')?.GET?.(getReq('/admin/pages?locale=es'), out.res, {})

    expect(out.body()).toContain('locale-selector')
    expect(out.body()).toMatch(/<option value="es" selected>Español<\/option>/)
    // The list reads the chosen locale, falling back to the default
    expect(allSql(pool)).toContain('COALESCE("title"->>\'es\', "title"->>\'en\') AS "title"')
  })

  it('an unknown locale falls back to the default locale', async () => {
    const pool = makeMockPool([{ id: '1', title: 'Hello', slug: 'hello' }])
    const out = capture()
    await adminRoutes(pool).get('/admin/pages')?.GET?.(getReq('/admin/pages?locale=xx'), out.res, {})

    expect(out.body()).toMatch(/<option value="en" selected>English<\/option>/)
    expect(allSql(pool)).not.toContain('xx')
  })

  it('the edit form shows locale tabs, the chosen locale value, and posts back to that locale', async () => {
    const pool = makeSequentialPool([[{ id: 'p1', title: JSON.stringify({ en: 'Hello', es: 'Hola' }), slug: 'hello' }]])
    const out = capture()
    await adminRoutes(pool).get('/admin/pages/:id/edit')?.GET?.(getReq('/admin/pages/p1/edit?locale=es'), out.res, { id: 'p1' })

    const html = out.body()
    expect(html).toContain('locale-tabs')
    expect(html).toMatch(/class="locale-tab locale-tab-active">Español</)
    expect(html).toMatch(/name="title"[^>]*value="Hola"|value="Hola"[^>]*name="title"/)
    expect(html).toContain('action="/admin/pages/p1/edit?locale=es"')
  })

  it('saving with ?locale=es merges the Spanish value into the JSONB column', async () => {
    const pool = makeSequentialPool([[{ id: 'p1', title: JSON.stringify({ en: 'Hello', es: 'Hola' }), slug: 'hello' }]])
    const routes = adminRoutes(pool)
    const page = capture()
    await routes.get('/admin/pages/:id/edit')?.GET?.(getReq('/admin/pages/p1/edit?locale=es'), page.res, { id: 'p1' })
    const token = csrfFrom(page.body())

    const out = capture()
    const body = new URLSearchParams({ _csrf: token, title: 'Hola de nuevo', slug: 'hello' }).toString()
    await routes.get('/admin/pages/:id/edit')?.POST?.(postReq('/admin/pages/p1/edit?locale=es', body), out.res, { id: 'p1' })

    expect(out.status()).toBe(302)
    expect(out.location()).toBe('/admin/pages?locale=es')
    expect(allSql(pool)).toContain('jsonb_build_object(\'es\'')
  })

  it('relation options from a localized collection are labelled in the default locale', async () => {
    const links = collection({
      slug: 'links',
      fields: [field.text({ name: 'label', required: true }), field.relation({ name: 'page', relationTo: 'pages' })]
    })
    const pool = makeMockPool([{ id: 'p1', title: 'Hello', slug: 'hello' }])
    const built = buildCms({ db: pool, secret: 'test-secret', collections: [pages, links], requireAuth: false, localization })
    if (built.isErr()) throw new Error(built.error.message)
    const out = capture()
    await built.value.adminRoutes.get('/admin/links/new')?.GET?.(getReq('/admin/links/new'), out.res, {})

    expect(allSql(pool)).toContain('COALESCE("title"->>\'en\', "title"->>\'en\') AS "title"')
  })
})
