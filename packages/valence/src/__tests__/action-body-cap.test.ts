/**
 * Form posts to loader/action routes are buffered in memory before the
 * action runs, so the read must be capped and must settle when the client
 * goes away. These tests run against a real HTTP server so chunked bodies
 * and dropped connections behave the way Node delivers them.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { createServer, request } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo } from 'node:net'
import { readActionBody, readRequestBody, DEFAULT_ACTION_MAX_BODY_BYTES } from '../action.js'
import type { RequestBodyError } from '../action.js'
import type { Result } from '@valencets/resultkit'
import { buildUserRouteMap } from '../route-generator.js'
import type { ActionContext, ActionResult, RouteHandler } from '../define-config.js'
import type { DbPool } from '@valencets/db'
import type { CmsInstance } from '@valencets/cms'

const pool = {} as DbPool
const cms = {} as CmsInstance

const fakeReq = (): EventEmitter & IncomingMessage => {
  const emitter = new EventEmitter() as EventEmitter & IncomingMessage
  Object.assign(emitter, { headers: {} })
  return emitter
}

const errorCode = (result: Result<string, RequestBodyError>): string =>
  result.isErr() ? result.error.code : 'ok'

describe('readActionBody', () => {
  it('defaults the cap to 1 MB', () => {
    expect(DEFAULT_ACTION_MAX_BODY_BYTES).toBe(1_048_576)
  })

  it('returns the body when it fits under the cap', async () => {
    const req = fakeReq()
    const pending = readActionBody(req, 16)
    req.emit('data', Buffer.from('name=Ada'))
    req.emit('end')
    const result = await pending
    expect(result.isOk()).toBe(true)
    expect(result.unwrap()).toBe('name=Ada')
  })

  it('accepts a body of exactly the cap', async () => {
    const req = fakeReq()
    const pending = readActionBody(req, 4)
    req.emit('data', Buffer.from('a=bc'))
    req.emit('end')
    expect((await pending).unwrap()).toBe('a=bc')
  })

  it('answers TOO_LARGE as soon as the body passes the cap', async () => {
    const req = fakeReq()
    const pending = readActionBody(req, 4)
    req.emit('data', Buffer.from('abc'))
    req.emit('data', Buffer.from('de'))
    const result = await pending
    expect(result.isErr()).toBe(true)
    expect(errorCode(result)).toBe('TOO_LARGE')
  })

  it('answers TOO_LARGE from Content-Length before reading anything', async () => {
    const req = fakeReq()
    Object.assign(req, { headers: { 'content-length': '5' } })
    const result = await readActionBody(req, 4)
    expect(errorCode(result)).toBe('TOO_LARGE')
  })

  it('answers STREAM_ERROR when the stream errors', async () => {
    const req = fakeReq()
    const pending = readActionBody(req, 16)
    req.emit('error', new Error('boom'))
    expect(errorCode(await pending)).toBe('STREAM_ERROR')
  })

  it('answers STREAM_ERROR when the client aborts', async () => {
    const req = fakeReq()
    const pending = readActionBody(req, 16)
    req.emit('aborted')
    expect(errorCode(await pending)).toBe('STREAM_ERROR')
  })

  it('answers STREAM_ERROR when the stream closes before it ends', async () => {
    const req = fakeReq()
    const pending = readActionBody(req, 16)
    req.emit('data', Buffer.from('a='))
    req.emit('close')
    expect(errorCode(await pending)).toBe('STREAM_ERROR')
  })
})

describe('readRequestBody (kept for apps that call it directly)', () => {
  it('rejects a body larger than the given cap', async () => {
    const req = fakeReq()
    const pending = readRequestBody(req, 4)
    req.emit('data', Buffer.from('abcde'))
    await expect(pending).rejects.toThrow(/exceeds 4 bytes/)
  })

  it('rejects when the client aborts instead of hanging', async () => {
    const req = fakeReq()
    const pending = readRequestBody(req)
    req.emit('aborted')
    await expect(pending).rejects.toThrow()
  })
})

interface Harness {
  readonly server: Server
  readonly port: number
  readonly settled: Promise<'resolved' | 'rejected'>
}

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => {
    s.closeAllConnections()
    s.close(() => { resolve() })
  })))
})

async function startHarness (handler: RouteHandler): Promise<Harness> {
  let markSettled: (outcome: 'resolved' | 'rejected') => void = () => {}
  const settled = new Promise<'resolved' | 'rejected'>((resolve) => { markSettled = resolve })
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    Promise.resolve(handler(req, res, {})).then(
      () => { markSettled('resolved') },
      () => { markSettled('rejected') }
    )
  })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
  return { server, port: (server.address() as AddressInfo).port, settled }
}

function actionHandler (action: (ctx: ActionContext) => Promise<ActionResult>, maxBodyBytes?: number): RouteHandler {
  const options = maxBodyBytes === undefined ? undefined : { maxBodyBytes }
  const map = buildUserRouteMap([{ path: '/contact', action }], '/nonexistent/fake/dir', pool, cms, undefined, options)
  const handler = map.get('/contact')?.get('POST')
  if (handler === undefined) return () => {}
  return handler
}

interface Reply { readonly status: number; readonly body: string }

function post (port: number, body: string, chunked: boolean): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = { 'Content-Type': 'application/x-www-form-urlencoded' }
    if (!chunked) headers['Content-Length'] = Buffer.byteLength(body)
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/contact', headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => { chunks.push(c) })
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf-8') }) })
    })
    req.on('error', reject)
    if (chunked) {
      // Two writes force Transfer-Encoding: chunked with no Content-Length.
      const half = Math.floor(body.length / 2)
      req.write(body.slice(0, half))
      req.end(body.slice(half))
      return
    }
    req.end(body)
  })
}

describe('action route body cap', () => {
  it('passes a small form post through to the action', async () => {
    const seen: string[] = []
    const action = async (ctx: ActionContext): Promise<ActionResult> => {
      seen.push(ctx.body.get('name') ?? '')
      return { data: { ok: true } }
    }
    const h = await startHarness(actionHandler(action, 64))
    const reply = await post(h.port, 'name=Ada', false)
    expect(reply.status).toBe(200)
    expect(seen).toEqual(['Ada'])
  })

  it('answers 413 for a declared length over the cap without running the action', async () => {
    const action = vi.fn(async (_ctx: ActionContext): Promise<ActionResult> => ({ data: {} }))
    const h = await startHarness(actionHandler(action, 64))
    const reply = await post(h.port, `name=${'x'.repeat(100)}`, false)
    expect(reply.status).toBe(413)
    expect(action).not.toHaveBeenCalled()
  })

  it('answers 413 for a chunked body that grows past the cap', async () => {
    const action = vi.fn(async (_ctx: ActionContext): Promise<ActionResult> => ({ data: {} }))
    const h = await startHarness(actionHandler(action, 64))
    const reply = await post(h.port, `name=${'x'.repeat(100)}`, true)
    expect(reply.status).toBe(413)
    expect(action).not.toHaveBeenCalled()
  })

  it('applies the 1 MB default when no cap is configured', async () => {
    const action = vi.fn(async (_ctx: ActionContext): Promise<ActionResult> => ({ data: {} }))
    const h = await startHarness(actionHandler(action))
    const reply = await post(h.port, `n=${'x'.repeat(DEFAULT_ACTION_MAX_BODY_BYTES)}`, true)
    expect(reply.status).toBe(413)
    expect(action).not.toHaveBeenCalled()
  })

  it('settles without rejecting when the client drops mid-body', async () => {
    const action = vi.fn(async (_ctx: ActionContext): Promise<ActionResult> => ({ data: {} }))
    const h = await startHarness(actionHandler(action, 1024))
    const socket = connect(h.port, '127.0.0.1')
    await new Promise<void>((resolve) => { socket.on('connect', () => { resolve() }) })
    socket.write('POST /contact HTTP/1.1\r\nHost: x\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 500\r\n\r\nname=Ad')
    await new Promise((resolve) => { setTimeout(resolve, 50) })
    socket.destroy()
    const outcome = await Promise.race([
      h.settled,
      new Promise<'hung'>((resolve) => { setTimeout(() => { resolve('hung') }, 2000) })
    ])
    expect(outcome).toBe('resolved')
    expect(action).not.toHaveBeenCalled()
  })
})

// Routes can await a session or database check before reading, so the client
// may be gone before the reader attaches its listeners.
describe('readActionBody after the client has already gone', () => {
  it('settles on a request that is already destroyed', async () => {
    const req = fakeReq()
    Object.assign(req, { destroyed: true })
    const outcome = await Promise.race([
      readActionBody(req, 16).then(errorCode),
      new Promise<string>((resolve) => { setTimeout(() => { resolve('hung') }, 500) })
    ])
    expect(outcome).toBe('STREAM_ERROR')
  })
})
