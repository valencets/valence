/**
 * Every cms route that buffers a body goes through read-body.ts, so the read
 * must be capped, must say "too large" distinctly so routes can answer 413,
 * and must settle when the client goes away before the body ends.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { createServer, request } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo } from 'node:net'
import { okAsync } from '@valencets/resultkit'
import type { Result } from '@valencets/resultkit'
import { readRawBody, readStringBody, bodyErrorStatus } from '../api/read-body.js'
import { CmsErrorCode } from '../schema/types.js'
import type { CmsError } from '../schema/types.js'
import { createRestRoutes } from '../api/rest-api.js'
import { createAuthRoutes } from '../auth/auth-routes.js'
import { createUploadHandler } from '../media/upload-handler.js'
import { createAdminRoutes } from '../admin/admin-routes.js'
import { createCollectionRegistry, createGlobalRegistry } from '../schema/registry.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'
import { makeMockPool } from './test-helpers.js'

vi.mock('../auth/session.js', () => ({
  validateSession: vi.fn()
}))

import { validateSession } from '../auth/session.js'

beforeEach(() => {
  vi.mocked(validateSession).mockReturnValue(okAsync('user-1'))
})

const ONE_MB = 1_048_576

type FakeReq = EventEmitter & IncomingMessage

const fakeReq = (headers: Record<string, string> = {}, method = 'POST', url = '/'): FakeReq => {
  const emitter = new EventEmitter() as FakeReq
  Object.assign(emitter, { headers, method, url, socket: {} })
  return emitter
}

const errorCode = <T>(result: Result<T, CmsError>): string =>
  result.isErr() ? result.error.code : 'ok'

describe('readRawBody', () => {
  it('returns the body when it fits under the cap', async () => {
    const req = fakeReq()
    const pending = readStringBody(req, 16)
    req.emit('data', Buffer.from('{"a":1}'))
    req.emit('end')
    expect((await pending).unwrap()).toBe('{"a":1}')
  })

  it('accepts a body of exactly the cap', async () => {
    const req = fakeReq()
    const pending = readRawBody(req, 4)
    req.emit('data', Buffer.from('abcd'))
    req.emit('end')
    expect((await pending).unwrap().toString('utf-8')).toBe('abcd')
  })

  it('answers PAYLOAD_TOO_LARGE as soon as the body passes the cap', async () => {
    const req = fakeReq()
    const pending = readRawBody(req, 4)
    req.emit('data', Buffer.from('abc'))
    req.emit('data', Buffer.from('de'))
    expect(errorCode(await pending)).toBe(CmsErrorCode.PAYLOAD_TOO_LARGE)
  })

  it('answers PAYLOAD_TOO_LARGE from Content-Length before reading anything', async () => {
    const req = fakeReq({ 'content-length': '5' })
    const result = await readRawBody(req, 4)
    expect(errorCode(result)).toBe(CmsErrorCode.PAYLOAD_TOO_LARGE)
  })

  it('answers INVALID_INPUT when the stream errors', async () => {
    const req = fakeReq()
    const pending = readRawBody(req, 16)
    req.emit('error', new Error('boom'))
    expect(errorCode(await pending)).toBe(CmsErrorCode.INVALID_INPUT)
  })

  it('settles when the client aborts instead of hanging', async () => {
    const req = fakeReq()
    const pending = readRawBody(req, 16)
    req.emit('aborted')
    expect(errorCode(await pending)).toBe(CmsErrorCode.INVALID_INPUT)
  })

  it('settles when the stream closes before it ends', async () => {
    const req = fakeReq()
    const pending = readRawBody(req, 16)
    req.emit('data', Buffer.from('{"a"'))
    req.emit('close')
    expect(errorCode(await pending)).toBe(CmsErrorCode.INVALID_INPUT)
  })

  it('keeps the body when close follows end', async () => {
    const req = fakeReq()
    const pending = readStringBody(req, 16)
    req.emit('data', Buffer.from('ok'))
    req.emit('end')
    req.emit('close')
    expect((await pending).unwrap()).toBe('ok')
  })
})

describe('bodyErrorStatus', () => {
  it('maps a too-large body to 413', () => {
    expect(bodyErrorStatus({ code: CmsErrorCode.PAYLOAD_TOO_LARGE, message: 'x' })).toBe(413)
  })

  it('maps any other read failure to 400', () => {
    expect(bodyErrorStatus({ code: CmsErrorCode.INVALID_INPUT, message: 'x' })).toBe(400)
  })
})

interface Captured { status: number; headers: Record<string, string | number>; body: string }

function captureRes (): { res: ServerResponse; captured: Captured } {
  const captured: Captured = { status: 0, headers: {}, body: '' }
  const res = {
    headersSent: false,
    writableEnded: false,
    statusCode: 200,
    setHeader: vi.fn((name: string, value: string | number) => { captured.headers[name] = value }),
    writeHead: vi.fn((status: number, headers?: Record<string, string | number>) => {
      captured.status = status
      if (headers) Object.assign(captured.headers, headers)
    }),
    end: vi.fn((data?: string) => { captured.body = data ?? '' })
  }
  return { res: res as object as ServerResponse, captured }
}

function postsRoutes (): ReturnType<typeof createRestRoutes> {
  const collections = createCollectionRegistry()
  collections.register(collection({
    slug: 'posts',
    fields: [field.text({ name: 'title', required: true }), field.slug({ name: 'slug', required: true })]
  }))
  return createRestRoutes(makeMockPool([]), collections, createGlobalRegistry())
}

const jsonHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
  'content-type': 'application/json',
  cookie: 'cms_session=valid-session-id',
  ...extra
})

describe('cms routes answer 413 for an oversized body', () => {
  it('REST create: declared length over 1 MB gets 413', async () => {
    const handler = postsRoutes().get('/api/posts')?.POST
    const req = fakeReq(jsonHeaders({ 'content-length': String(ONE_MB + 1) }), 'POST', '/api/posts')
    const { res, captured } = captureRes()
    await handler!(req, res, {})
    expect(captured.status).toBe(413)
  })

  it('REST create: a streamed body past 1 MB gets 413', async () => {
    const handler = postsRoutes().get('/api/posts')?.POST
    const req = fakeReq(jsonHeaders(), 'POST', '/api/posts')
    const { res, captured } = captureRes()
    const pending = handler!(req, res, {})
    await new Promise((resolve) => { setTimeout(resolve, 0) })
    req.emit('data', Buffer.alloc(ONE_MB + 1, 0x20))
    await pending
    expect(captured.status).toBe(413)
  })

  it('REST bulk: declared length over 1 MB gets 413', async () => {
    const handler = postsRoutes().get('/api/posts/bulk')?.POST
    const req = fakeReq(jsonHeaders({ 'content-length': String(ONE_MB + 1) }), 'POST', '/api/posts/bulk')
    const { res, captured } = captureRes()
    await handler!(req, res, {})
    expect(captured.status).toBe(413)
  })

  it('login: declared length over 1 MB gets 413', async () => {
    const routes = createAuthRoutes(makeMockPool(), createCollectionRegistry())
    const handler = routes.get('/api/users/login')?.POST
    const req = fakeReq(jsonHeaders({ 'content-length': String(ONE_MB + 1) }), 'POST', '/api/users/login')
    const { res, captured } = captureRes()
    await handler!(req, res, {})
    expect(captured.status).toBe(413)
  })

  it('media upload: declared length over the upload cap gets 413', async () => {
    const handler = createUploadHandler('/tmp/valence-read-body-cap-never-written')
    const req = fakeReq({ 'x-filename': 'a.jpg', 'content-length': String(10_485_761) }, 'POST', '/media/upload')
    const { res, captured } = captureRes()
    await handler(req, res)
    expect(captured.status).toBe(413)
  })
})

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => {
    s.closeAllConnections()
    s.close(() => { resolve() })
  })))
})

describe('readStringBody on a real connection', () => {
  async function start (maxBytes: number): Promise<{ port: number; outcomes: Array<string> ; next: () => Promise<string> }> {
    const outcomes: string[] = []
    let waiters: Array<(v: string) => void> = []
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      readStringBody(req, maxBytes).then((result) => {
        const outcome = result.isOk() ? 'ok' : result.error.code
        outcomes.push(outcome)
        waiters.forEach((w) => { w(outcome) })
        waiters = []
        if (!res.writableEnded) {
          res.writeHead(result.isOk() ? 200 : bodyErrorStatus(result.error), { Connection: 'close' })
          res.end()
        }
      }, () => { outcomes.push('rejected') })
    })
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const next = (): Promise<string> => new Promise((resolve) => { waiters.push(resolve) })
    return { port: (server.address() as AddressInfo).port, outcomes, next }
  }

  it('answers 413 to a chunked body that grows past the cap', async () => {
    const h = await start(64)
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: h.port, method: 'POST', path: '/' }, (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on('error', reject)
      req.write('x'.repeat(50))
      req.end('x'.repeat(50))
    })
    expect(status).toBe(413)
  })

  it('settles without rejecting when the client drops mid-body', async () => {
    const h = await start(1024)
    const settled = h.next()
    const socket = connect(h.port, '127.0.0.1')
    await new Promise<void>((resolve) => { socket.on('connect', () => { resolve() }) })
    socket.write('POST / HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"a"')
    await new Promise((resolve) => { setTimeout(resolve, 50) })
    socket.destroy()
    const outcome = await Promise.race([
      settled,
      new Promise<string>((resolve) => { setTimeout(() => { resolve('hung') }, 2000) })
    ])
    expect(outcome).toBe(CmsErrorCode.INVALID_INPUT)
    expect(h.outcomes).not.toContain('rejected')
  })
})

// REST writes and admin routes await a session or database check before they
// read, so the client can be gone before the reader attaches its listeners.
describe('readRawBody after the client has already gone', () => {
  it('settles on a request that is already destroyed', async () => {
    const req = fakeReq()
    Object.assign(req, { destroyed: true })
    const outcome = await Promise.race([
      readRawBody(req, 16).then(errorCode),
      new Promise<string>((resolve) => { setTimeout(() => { resolve('hung') }, 500) })
    ])
    expect(outcome).toBe(CmsErrorCode.INVALID_INPUT)
  })

  async function readAfterClose (send: (socket: ReturnType<typeof connect>) => void): Promise<string> {
    let settle: (v: string) => void = () => {}
    const outcome = new Promise<string>((resolve) => { settle = resolve })
    const server = createServer((req: IncomingMessage) => {
      // Read only once the connection is gone, as a route that awaited the database would.
      req.once('close', () => {
        setTimeout(() => {
          readRawBody(req, 1024).then((r) => { settle(errorCode(r)) }, () => { settle('rejected') })
        }, 20)
      })
    })
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const socket = connect((server.address() as AddressInfo).port, '127.0.0.1')
    socket.on('error', () => {})
    await new Promise<void>((resolve) => { socket.on('connect', () => { resolve() }) })
    send(socket)
    return Promise.race([
      outcome,
      new Promise<string>((resolve) => { setTimeout(() => { resolve('hung') }, 2000) })
    ])
  }

  it('settles when the client dropped mid-body before the read began', async () => {
    const outcome = await readAfterClose((socket) => {
      socket.write('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 500\r\n\r\n{"a"')
      setTimeout(() => { socket.destroy() }, 50)
    })
    expect(outcome).toBe(CmsErrorCode.INVALID_INPUT)
  })

  it('settles when the client half-closed before the read began', async () => {
    const outcome = await readAfterClose((socket) => {
      socket.end('POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\n\r\nabc')
    })
    expect(outcome).toBe(CmsErrorCode.INVALID_INPUT)
  })
})

// Without Connection: close, Node keeps reading and discarding the rest of an
// oversized upload after the 413 is sent.
describe('413 answers close the connection', () => {
  function adminRoutes (): ReturnType<typeof createAdminRoutes> {
    const collections = createCollectionRegistry()
    collections.register(collection({
      slug: 'posts',
      fields: [field.text({ name: 'title', required: true })],
      versions: { drafts: true }
    }))
    return createAdminRoutes(makeMockPool([]), collections, { requireAuth: false })
  }

  const adminPosts = [
    '/admin/login',
    '/admin/posts/new',
    '/admin/posts/:id/delete',
    '/admin/posts/:id/unpublish',
    '/admin/posts/bulk',
    '/admin/posts/:id/edit',
    '/admin/posts/:id/autosave'
  ]

  for (const path of adminPosts) {
    it(`admin POST ${path}`, async () => {
      const handler = adminRoutes().get(path)?.POST
      expect(handler).toBeDefined()
      const req = fakeReq({
        'content-type': 'application/x-www-form-urlencoded',
        'content-length': String(ONE_MB + 1)
      }, 'POST', path.replace(':id', 'abc'))
      const { res, captured } = captureRes()
      await handler!(req, res, { id: 'abc' })
      expect(captured.status).toBe(413)
      expect(captured.headers.Connection).toBe('close')
    })
  }

  it('media upload', async () => {
    const handler = createUploadHandler('/tmp/valence-read-body-cap-never-written')
    const req = fakeReq({ 'x-filename': 'a.jpg', 'content-length': String(10_485_761) }, 'POST', '/media/upload')
    const { res, captured } = captureRes()
    await handler(req, res)
    expect(captured.status).toBe(413)
    expect(captured.headers.Connection).toBe('close')
  })
})
