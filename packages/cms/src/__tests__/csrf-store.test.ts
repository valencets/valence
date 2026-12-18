import { describe, it, expect, vi, afterEach } from 'vitest'
import { createAdminCsrfStore } from '../admin/csrf-store.js'

const SMALL = Object.freeze({ ttlMs: 1_000, maxLoginTokens: 2, maxSessions: 2, maxTokensPerSession: 2 })

afterEach(() => {
  vi.useRealTimers()
})

describe('admin CSRF token store', () => {
  it('keeps login tokens and session tokens apart', () => {
    const store = createAdminCsrfStore(SMALL)
    const login = store.issueLogin()
    const session = store.issue('s1')
    expect(store.consume(login, 's1')).toBe(false)
    expect(store.check(login, '')).toBe(false)
    expect(store.consumeLogin(session)).toBe(false)
    expect(store.consumeLogin(login)).toBe(true)
    expect(store.consumeLogin(login)).toBe(false)
  })

  it('drops the session that got a token longest ago past maxSessions', () => {
    const store = createAdminCsrfStore(SMALL)
    const t1 = store.issue('s1')
    const t2 = store.issue('s2')
    store.issue('s1')
    store.issue('s3')
    expect(store.check(t2, 's2')).toBe(false)
    expect(store.check(t1, 's1')).toBe(true)
  })

  it('keeps at most maxTokensPerSession per session, dropping the oldest', () => {
    const store = createAdminCsrfStore(SMALL)
    const first = store.issue('s1')
    const second = store.issue('s1')
    const third = store.issue('s1')
    expect(store.check(first, 's1')).toBe(false)
    expect(store.check(second, 's1')).toBe(true)
    expect(store.check(third, 's1')).toBe(true)
  })

  it('refuses a token past its TTL', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(0)
    const store = createAdminCsrfStore(SMALL)
    const login = store.issueLogin()
    const session = store.issue('s1')
    vi.setSystemTime(1_001)
    expect(store.consumeLogin(login)).toBe(false)
    expect(store.consume(session, 's1')).toBe(false)
  })

  it('refuses malformed and empty submissions', () => {
    const store = createAdminCsrfStore(SMALL)
    store.issue('s1')
    store.issueLogin()
    expect(store.check('', 's1')).toBe(false)
    expect(store.consume('not-a-token', 's1')).toBe(false)
    expect(store.consumeLogin('')).toBe(false)
  })
})
