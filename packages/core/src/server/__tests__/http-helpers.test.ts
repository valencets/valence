import { describe, it, expect } from 'vitest'
import { EventEmitter } from 'node:events'
import type { ServerResponse, IncomingMessage } from 'node:http'
import { sendHtml, sendError, isFragmentRequest, readBody, MAX_BODY_BYTES } from '../http-helpers.js'

function mockRes (): ServerResponse & { _status: number; _headers: Record<string, string | number>; _body: string } {
  const res = {
    _status: 0,
    _headers: {} as Record<string, string | number>,
    _body: '',
    writeHead (status: number, headers?: Record<string, string | number>) {
      res._status = status
      if (headers) Object.assign(res._headers, headers)
      return res
    },
    end (body?: string) {
      if (body) res._body = body
    }
  }
  return res as unknown as ServerResponse & { _status: number; _headers: Record<string, string | number>; _body: string }
}

describe('sendHtml', () => {
  it('sends html with Content-Type header', () => {
    const res = mockRes()
    sendHtml(res, '<p>Hello</p>')
    expect(res._status).toBe(200)
    expect(res._headers['Content-Type']).toBe('text/html; charset=utf-8')
    expect(res._body).toBe('<p>Hello</p>')
  })

  it('sends with custom status code', () => {
    const res = mockRes()
    sendHtml(res, '<p>Not Found</p>', 404)
    expect(res._status).toBe(404)
  })

  it('merges extra headers when provided', () => {
    const res = mockRes()
    sendHtml(res, '<p>Test</p>', 200, {
      'X-Valence-Version': 'abc123',
      'X-Valence-Title': 'Test Page'
    })
    expect(res._headers['X-Valence-Version']).toBe('abc123')
    expect(res._headers['X-Valence-Title']).toBe('Test Page')
    expect(res._headers['Content-Type']).toBe('text/html; charset=utf-8')
  })

  it('works without extra headers (backward compatible)', () => {
    const res = mockRes()
    sendHtml(res, '<p>No extras</p>')
    expect(res._headers['Content-Type']).toBe('text/html; charset=utf-8')
    expect(res._body).toBe('<p>No extras</p>')
  })
})

describe('sendError', () => {
  it('escapes error message text before rendering html', () => {
    const res = mockRes()
    sendError(res, {
      code: 'VALIDATION_ERROR',
      message: '<script>alert(1)</script>',
      statusCode: 400
    })

    expect(res._status).toBe(400)
    expect(res._body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(res._body).not.toContain('<script>')
  })
})

describe('isFragmentRequest', () => {
  it('returns true when X-Valence-Fragment is 1', () => {
    const req = { headers: { 'x-valence-fragment': '1' } } as unknown as IncomingMessage
    expect(isFragmentRequest(req)).toBe(true)
  })

  it('returns false when header is missing', () => {
    const req = { headers: {} } as unknown as IncomingMessage
    expect(isFragmentRequest(req)).toBe(false)
  })
})

describe('readBody', () => {
  function mockReq (): EventEmitter & IncomingMessage {
    const emitter = new EventEmitter()
    return emitter as EventEmitter & IncomingMessage
  }

  it('reads a normal body', async () => {
    const req = mockReq()
    const promise = readBody(req)
    req.emit('data', Buffer.from('hello'))
    req.emit('end')
    const result = await promise
    expect(result.isOk()).toBe(true)
    if (result.isOk()) {
      expect(result.value).toBe('hello')
    }
  })

  it('rejects when body exceeds MAX_BODY_BYTES', async () => {
    const req = mockReq()
    const promise = readBody(req)
    const oversized = Buffer.alloc(MAX_BODY_BYTES + 1, 'x')
    req.emit('data', oversized)
    const result = await promise
    expect(result.isErr()).toBe(true)
    if (result.isErr()) {
      expect(result.error.message).toContain('Body exceeds')
    }
  })

  it('rejects when cumulative chunks exceed limit', async () => {
    const req = mockReq()
    const promise = readBody(req)
    const half = Buffer.alloc(Math.ceil(MAX_BODY_BYTES / 2) + 1, 'x')
    req.emit('data', half)
    req.emit('data', half)
    const result = await promise
    expect(result.isErr()).toBe(true)
    if (result.isErr()) {
      expect(result.error.message).toContain('Body exceeds')
    }
  })

  it('rejects when request emits error', async () => {
    const req = mockReq()
    const promise = readBody(req)
    req.emit('error', new Error('socket failure'))
    const result = await promise
    expect(result.isErr()).toBe(true)
    if (result.isErr()) {
      expect(result.error.message).toContain('socket failure')
    }
  })

  it('rejects when request is aborted', async () => {
    const req = mockReq()
    const promise = readBody(req)
    req.emit('aborted')
    const result = await promise
    expect(result.isErr()).toBe(true)
    if (result.isErr()) {
      expect(result.error.message).toContain('Request body aborted')
    }
  })

  it('returns cached body on a second read without re-consuming the stream', async () => {
    const req = mockReq()
    const firstRead = readBody(req)
    req.emit('data', Buffer.from('cached'))
    req.emit('end')

    const firstResult = await firstRead
    expect(firstResult.isOk()).toBe(true)

    const secondResult = await readBody(req)
    expect(secondResult.isOk()).toBe(true)
    if (secondResult.isOk()) {
      expect(secondResult.value).toBe('cached')
    }
  })

  it('exports MAX_BODY_BYTES as a number', () => {
    expect(typeof MAX_BODY_BYTES).toBe('number')
    expect(MAX_BODY_BYTES).toBeGreaterThan(0)
  })
})

describe('sendIslandHtml', () => {
  it('sends html fragment with X-Valence-Fragment header', async () => {
    const { sendIslandHtml } = await import('../http-helpers.js')
    const res = mockRes()
    sendIslandHtml(res, '<p>Island content</p>')
    expect(res._status).toBe(200)
    expect(res._headers['Content-Type']).toBe('text/html; charset=utf-8')
    expect(res._headers['X-Valence-Fragment']).toBe('1')
    expect(res._body).toBe('<p>Island content</p>')
  })

  it('sets Cache-Control with maxAge option', async () => {
    const { sendIslandHtml } = await import('../http-helpers.js')
    const res = mockRes()
    sendIslandHtml(res, '<p>Cached island</p>', { maxAge: 60 })
    expect(res._headers['Cache-Control']).toBe('public, max-age=60, stale-while-revalidate=30')
  })

  it('defaults to no Cache-Control without maxAge', async () => {
    const { sendIslandHtml } = await import('../http-helpers.js')
    const res = mockRes()
    sendIslandHtml(res, '<p>No cache</p>')
    expect(res._headers['Cache-Control']).toBeUndefined()
  })
})

// Middleware can await before reading, so the client may be gone by then.
describe('readBody after the client has already gone', () => {
  it('settles with an error on a request that is already destroyed', async () => {
    const req = Object.assign(new EventEmitter(), { destroyed: true }) as EventEmitter & IncomingMessage
    const outcome = await Promise.race([
      readBody(req).then((r) => r.isErr() ? 'err' : 'ok'),
      new Promise<string>((resolve) => { setTimeout(() => { resolve('hung') }, 500) })
    ])
    expect(outcome).toBe('err')
  })
})
