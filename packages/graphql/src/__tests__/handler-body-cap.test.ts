/**
 * POST /graphql buffers the whole body before parsing, so the read must be
 * capped (413 above it) and must settle when the client goes away: a
 * rejection inside the server's request callback stops the process.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { createServer, request } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo } from 'node:net'
import { GraphQLObjectType, GraphQLSchema, GraphQLString } from 'graphql'
import { createGraphQLHandler } from '../handler.js'

const ONE_MB = 1_048_576

const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: { hello: { type: GraphQLString, resolve: () => 'world' } }
  })
})

type FakeReq = EventEmitter & IncomingMessage

const fakeReq = (headers: Record<string, string> = {}): FakeReq => {
  const emitter = new EventEmitter() as FakeReq
  Object.assign(emitter, { method: 'POST', url: '/graphql', headers })
  return emitter
}

interface Captured { status: number; headers: Record<string, string | number>; body: string }

function captureRes (): { res: ServerResponse; captured: Captured } {
  const captured: Captured = { status: 0, headers: {}, body: '' }
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead: vi.fn((status: number, headers?: Record<string, string | number>) => {
      captured.status = status
      if (headers) Object.assign(captured.headers, headers)
    }),
    end: vi.fn((data?: string) => { captured.body = data ?? '' })
  }
  return { res: res as object as ServerResponse, captured }
}

const tick = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0) })

const settleWithin = <T>(p: Promise<T>, ms = 1000): Promise<'resolved' | 'rejected' | 'hung'> =>
  Promise.race([
    p.then(() => 'resolved' as const, () => 'rejected' as const),
    new Promise<'hung'>((resolve) => { setTimeout(() => { resolve('hung') }, ms) })
  ])

describe('createGraphQLHandler body cap', () => {
  it('answers 413 for a declared length over 1 MB without reading the body', async () => {
    const handler = createGraphQLHandler(schema)
    const req = fakeReq({ 'content-length': String(ONE_MB + 1) })
    const { res, captured } = captureRes()
    await handler(req, res)
    expect(captured.status).toBe(413)
    expect(JSON.parse(captured.body).errors[0].message).toMatch(/too large/i)
  })

  it('answers 413 for a streamed body that grows past 1 MB', async () => {
    const handler = createGraphQLHandler(schema)
    const req = fakeReq()
    const { res, captured } = captureRes()
    const pending = handler(req, res)
    await tick()
    req.emit('data', Buffer.alloc(ONE_MB + 1, 0x20))
    expect(await settleWithin(pending)).toBe('resolved')
    expect(captured.status).toBe(413)
  })

  it('still answers a query that fits', async () => {
    const handler = createGraphQLHandler(schema)
    const req = fakeReq()
    const { res, captured } = captureRes()
    const pending = handler(req, res)
    await tick()
    req.emit('data', Buffer.from(JSON.stringify({ query: '{ hello }' })))
    req.emit('end')
    await pending
    expect(captured.status).toBe(200)
    expect(JSON.parse(captured.body)).toEqual({ data: { hello: 'world' } })
  })

  it('resolves with 400 instead of rejecting when the stream errors', async () => {
    const handler = createGraphQLHandler(schema)
    const req = fakeReq()
    const { res, captured } = captureRes()
    const pending = handler(req, res)
    await tick()
    req.emit('error', new Error('ECONNRESET'))
    expect(await settleWithin(pending)).toBe('resolved')
    expect(captured.status).toBe(400)
  })

  it('settles when the client aborts', async () => {
    const handler = createGraphQLHandler(schema)
    const req = fakeReq()
    const { res } = captureRes()
    const pending = handler(req, res)
    await tick()
    req.emit('aborted')
    expect(await settleWithin(pending)).toBe('resolved')
  })

  it('settles when the stream closes before it ends', async () => {
    const handler = createGraphQLHandler(schema)
    const req = fakeReq()
    const { res } = captureRes()
    const pending = handler(req, res)
    await tick()
    req.emit('data', Buffer.from('{"query"'))
    req.emit('close')
    expect(await settleWithin(pending)).toBe('resolved')
  })
})

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => {
    s.closeAllConnections()
    s.close(() => { resolve() })
  })))
})

describe('createGraphQLHandler on a real connection', () => {
  async function start (): Promise<{ port: number; outcomes: string[]; next: () => Promise<string> }> {
    const handler = createGraphQLHandler(schema)
    const outcomes: string[] = []
    let waiters: Array<(v: string) => void> = []
    const record = (outcome: string): void => {
      outcomes.push(outcome)
      waiters.forEach((w) => { w(outcome) })
      waiters = []
    }
    const server = createServer((req, res) => {
      handler(req, res).then(() => { record('resolved') }, () => { record('rejected') })
    })
    servers.push(server)
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => { resolve() }) })
    const next = (): Promise<string> => new Promise((resolve) => { waiters.push(resolve) })
    return { port: (server.address() as AddressInfo).port, outcomes, next }
  }

  function post (port: number, body: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/graphql', headers: { 'Content-Type': 'application/json' } }, (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on('error', reject)
      // Two writes force Transfer-Encoding: chunked with no Content-Length.
      const half = Math.floor(body.length / 2)
      req.write(body.slice(0, half))
      req.end(body.slice(half))
    })
  }

  it('answers 413 to a chunked body past 1 MB', async () => {
    const h = await start()
    expect(await post(h.port, `{"query":"${'x'.repeat(ONE_MB)}"}`)).toBe(413)
  })

  it('settles without rejecting when the client drops mid-body, and keeps serving', async () => {
    const h = await start()
    const settled = h.next()
    const socket = connect(h.port, '127.0.0.1')
    await new Promise<void>((resolve) => { socket.on('connect', () => { resolve() }) })
    socket.write('POST /graphql HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"query"')
    await new Promise((resolve) => { setTimeout(resolve, 50) })
    socket.destroy()
    const outcome = await Promise.race([
      settled,
      new Promise<string>((resolve) => { setTimeout(() => { resolve('hung') }, 2000) })
    ])
    expect(outcome).toBe('resolved')
    expect(await post(h.port, JSON.stringify({ query: '{ hello }' }))).toBe(200)
  })
})
