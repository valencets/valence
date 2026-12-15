import { describe, it, expect, vi, afterEach } from 'vitest'
import { okAsync } from '@valencets/resultkit'
import { createAuthRoutes } from '../auth/auth-routes.js'
import { createCollectionRegistry } from '../schema/registry.js'
import { makeMockPool, asReq, asRes } from './test-helpers.js'
import type { MockIncomingMessage, MockServerResponse, MockSql } from './test-helpers.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import * as passwordModule from '../auth/password.js'

function makeReq (body: string): IncomingMessage {
  const req: MockIncomingMessage = {
    method: 'POST',
    url: '',
    headers: { 'content-type': 'application/json' },
    socket: {},
    on: vi.fn((event: string, cb: (data?: Buffer) => void) => {
      if (event === 'data') cb(Buffer.from(body))
      if (event === 'end') cb()
      return req
    }),
    removeAllListeners: vi.fn(() => req)
  }
  return asReq(req)
}

function makeRes (): ServerResponse & { body: string } {
  const res: MockServerResponse = {
    writeHead: vi.fn(),
    end: vi.fn((data?: string) => { res.body = data ?? '' }),
    body: '',
    statusCode: 200
  }
  return asRes<{ body: string }>(res)
}

afterEach(() => { vi.restoreAllMocks() })

describe('POST /api/users/login — revoking older sessions', () => {
  // Login ends the user's other sessions on purpose (one session per user).
  // If that fails, the older ones stay valid, so the login must not succeed
  // as if they had been ended.
  it('fails with 500 and issues no session when older sessions cannot be ended', async () => {
    vi.spyOn(passwordModule, 'verifyPassword').mockReturnValue(okAsync(true))
    const pool = makeMockPool([{ id: 'u1', email: 'a@b.c', password_hash: 'h', name: 'A' }])
    const unsafe = (pool.sql as MockSql).unsafe
    unsafe.mockImplementation((text: string) => text.includes('WHERE user_id = $1')
      ? Promise.reject(new Error('connection lost'))
      : Promise.resolve([{ id: 'u1', user_id: 'u1', email: 'a@b.c', password_hash: 'h', name: 'A' }]))
    const routes = createAuthRoutes(pool, createCollectionRegistry())
    const res = makeRes()
    await routes.get('/api/users/login')!.POST!(makeReq(JSON.stringify({ email: 'a@b.c', password: 'pw-123456' })), res, {})

    expect(vi.mocked(res.writeHead).mock.calls[0]?.[0]).toBe(500)
    const sql = unsafe.mock.calls.map(c => String(c[0]))
    expect(sql.some(s => s.startsWith('INSERT INTO cms_sessions'))).toBe(false)
  })
})
