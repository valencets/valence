import { describe, it, expect } from 'vitest'
import { createIngestionHandler, DEFAULT_BEACON_MAX_BYTES } from '../handler.js'

import { makeMockPool } from '@valencets/db/test'

function mockReq (body: string, method = 'POST', headers?: Record<string, string>): import('node:http').IncomingMessage {
  const req = {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    url: '/api/telemetry'
  } as import('node:http').IncomingMessage

  // Simulate readable stream
  const chunks = [Buffer.from(body)]

  req.on = ((event: string, cb: (chunk: Buffer) => void) => {
    if (event === 'data') {
      for (const chunk of chunks) cb(chunk)
    }
    if (event === 'end') {
      setTimeout(() => cb(null as never), 0)
    }
    return req
  }) as typeof req.on

  return req
}

function mockRes (): import('node:http').ServerResponse & { _status: number; _body: string } {
  const res = {
    _status: 200,
    _body: '',
    _headers: {} as Record<string, string>,
    headersSent: false,
    writeHead (status: number) { res._status = status; return res },
    setHeader (key: string, value: string) { res._headers[key] = value; return res },
    end (body?: string) { res._body = body ?? ''; res.headersSent = true }
  }
  return res as never
}

describe('createIngestionHandler', () => {
  it('returns a handler function', () => {
    const pool = makeMockPool([])
    const handler = createIngestionHandler({ pool })
    expect(typeof handler).toBe('function')
  })

  it('returns 200 on valid beacon payload', async () => {
    const pool = makeMockPool([{ id: 'session-1' }])
    const handler = createIngestionHandler({ pool })
    const payload = JSON.stringify([{
      id: 'evt-1',
      timestamp: Date.now(),
      type: 'CLICK',
      targetDOMNode: 'button.cta',
      x_coord: 100,
      y_coord: 200,
      isDirty: false,
      schema_version: 1,
      site_id: 'test-site',
      path: '/',
      referrer: ''
    }])
    const res = mockRes()
    await handler(mockReq(payload), res as never)
    expect(res._status).toBe(200)
  })

  it('returns 200 on invalid payload (silent accept)', async () => {
    const pool = makeMockPool([])
    const handler = createIngestionHandler({ pool })
    const res = mockRes()
    await handler(mockReq('not json'), res as never)
    // Silent accept: always 200 to prevent client retries
    expect(res._status).toBe(200)
  })

  it('returns 200 on empty array', async () => {
    const pool = makeMockPool([])
    const handler = createIngestionHandler({ pool })
    const res = mockRes()
    await handler(mockReq('[]'), res as never)
    expect(res._status).toBe(200)
  })

  it('returns 200 with ingested 0 when DNT header is "1"', async () => {
    const pool = makeMockPool([])
    const handler = createIngestionHandler({ pool })
    const payload = JSON.stringify([{
      id: 'evt-1',
      timestamp: Date.now(),
      type: 'CLICK',
      targetDOMNode: 'button.cta',
      x_coord: 100,
      y_coord: 200,
      isDirty: false,
      schema_version: 1,
      site_id: 'test-site',
      path: '/',
      referrer: ''
    }])
    const res = mockRes()
    await handler(mockReq(payload, 'POST', { dnt: '1' }), res as never)
    expect(res._status).toBe(200)
    const body = JSON.parse(res._body) as { ok: boolean; ingested: number }
    expect(body.ingested).toBe(0)
  })

  it('processes normally when DNT header is "0"', async () => {
    const pool = makeMockPool([{ id: 'session-1' }])
    const handler = createIngestionHandler({ pool })
    const payload = JSON.stringify([{
      id: 'evt-1',
      timestamp: Date.now(),
      type: 'CLICK',
      targetDOMNode: 'button.cta',
      x_coord: 100,
      y_coord: 200,
      isDirty: false,
      schema_version: 1,
      site_id: 'test-site',
      path: '/',
      referrer: ''
    }])
    const res = mockRes()
    await handler(mockReq(payload, 'POST', { dnt: '0' }), res as never)
    expect(res._status).toBe(200)
  })

  it('processes normally when DNT header is absent', async () => {
    const pool = makeMockPool([{ id: 'session-1' }])
    const handler = createIngestionHandler({ pool })
    const payload = JSON.stringify([{
      id: 'evt-1',
      timestamp: Date.now(),
      type: 'CLICK',
      targetDOMNode: 'button.cta',
      x_coord: 100,
      y_coord: 200,
      isDirty: false,
      schema_version: 1,
      site_id: 'test-site',
      path: '/',
      referrer: ''
    }])
    const res = mockRes()
    await handler(mockReq(payload, 'POST'), res as never)
    expect(res._status).toBe(200)
  })

  describe('body size limit', () => {
    it('defaults to 64 KB', () => {
      expect(DEFAULT_BEACON_MAX_BYTES).toBe(65_536)
    })

    it('returns 413 when the body exceeds the default limit', async () => {
      const pool = makeMockPool([])
      const handler = createIngestionHandler({ pool })
      const res = mockRes()
      await handler(mockReq('x'.repeat(DEFAULT_BEACON_MAX_BYTES + 1)), res as never)
      expect(res._status).toBe(413)
    })

    it('returns 413 early when Content-Length declares an oversized body', async () => {
      const pool = makeMockPool([])
      const handler = createIngestionHandler({ pool, maxBodyBytes: 100 })
      const res = mockRes()
      await handler(mockReq('[]', 'POST', { 'content-length': '101' }), res as never)
      expect(res._status).toBe(413)
    })

    it('accepts a body exactly at the limit', async () => {
      const pool = makeMockPool([])
      const handler = createIngestionHandler({ pool, maxBodyBytes: 2 })
      const res = mockRes()
      await handler(mockReq('[]'), res as never)
      expect(res._status).toBe(200)
    })

    it('honours a configured maxBodyBytes', async () => {
      const pool = makeMockPool([])
      const handler = createIngestionHandler({ pool, maxBodyBytes: 10 })
      const res = mockRes()
      await handler(mockReq('x'.repeat(11)), res as never)
      expect(res._status).toBe(413)
      expect(JSON.parse(res._body)).toEqual({ error: 'Request entity too large' })
    })

    it('stays silent-accept (200) on a stream error under the limit', async () => {
      const pool = makeMockPool([])
      const handler = createIngestionHandler({ pool })
      const req = {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        url: '/api/telemetry'
      } as import('node:http').IncomingMessage
      req.on = ((event: string, cb: (err: Error) => void) => {
        if (event === 'error') setTimeout(() => cb(new Error('reset')), 0)
        return req
      }) as typeof req.on
      const res = mockRes()
      await handler(req, res as never)
      expect(res._status).toBe(200)
    })
  })
})
