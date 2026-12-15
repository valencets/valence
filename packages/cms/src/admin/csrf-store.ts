import { generateCsrfToken, validateCsrfToken } from '@valencets/core/server'

/** token -> time it was issued (ms) */
type TokenBucket = Map<string, number>

export interface AdminCsrfStoreLimits {
  readonly ttlMs: number
  /** Login-page tokens, handed to anyone without a session. */
  readonly maxLoginTokens: number
  /** Sessions with live tokens; the one that got a token longest ago is dropped first. */
  readonly maxSessions: number
  readonly maxTokensPerSession: number
}

export const ADMIN_CSRF_LIMITS: AdminCsrfStoreLimits = Object.freeze({
  ttlMs: 3_600_000,
  maxLoginTokens: 1_000,
  maxSessions: 1_000,
  maxTokensPerSession: 100
})

/**
 * Admin CSRF tokens, each tied to whoever loaded the page.
 *
 * Login-page tokens live apart and only the login form accepts them: the login page hands
 * one to anyone, so a token from it must never authorize a write. Every other token belongs
 * to the session id (the `cms_session` cookie) that loaded the page, or to the empty key
 * when the admin runs with requireAuth: false and the browser has no session. Login-page
 * floods cannot push an editor's tokens out, because the two pools are capped separately.
 */
export interface AdminCsrfStore {
  issueLogin (): string
  consumeLogin (submitted: string): boolean
  issue (sessionKey: string): string
  /** Single-use: a match is removed. */
  consume (submitted: string, sessionKey: string): boolean
  /** Leaves the token in place; autosave posts the edit form's own token every few seconds. */
  check (submitted: string, sessionKey: string): boolean
}

function dropExpired (bucket: TokenBucket, now: number, ttlMs: number): void {
  for (const [token, createdAt] of bucket) {
    if (now - createdAt > ttlMs) bucket.delete(token)
  }
}

function dropOldestBeyond<K, V> (map: Map<K, V>, max: number): void {
  for (const key of map.keys()) {
    if (map.size <= max) return
    map.delete(key)
  }
}

// Compares against every live token of the bucket with the timing-safe check, so how long
// a lookup takes says nothing about how much of a guess matched.
function findToken (bucket: TokenBucket, submitted: string, now: number, ttlMs: number): string | undefined {
  dropExpired(bucket, now, ttlMs)
  for (const stored of bucket.keys()) {
    if (validateCsrfToken(submitted, stored)) return stored
  }
  return undefined
}

export function createAdminCsrfStore (limits: AdminCsrfStoreLimits = ADMIN_CSRF_LIMITS): AdminCsrfStore {
  const loginTokens: TokenBucket = new Map()
  const sessions = new Map<string, TokenBucket>()

  function sessionBucket (sessionKey: string): TokenBucket {
    const bucket = sessions.get(sessionKey) ?? new Map<string, number>()
    // Re-insert so the session that got a token most recently is dropped last
    sessions.delete(sessionKey)
    sessions.set(sessionKey, bucket)
    dropOldestBeyond(sessions, limits.maxSessions)
    return bucket
  }

  function findInSession (submitted: string, sessionKey: string): { bucket: TokenBucket, token: string } | undefined {
    const bucket = sessions.get(sessionKey)
    if (bucket === undefined) return undefined
    const token = findToken(bucket, submitted, Date.now(), limits.ttlMs)
    if (bucket.size === 0) sessions.delete(sessionKey)
    return token === undefined ? undefined : { bucket, token }
  }

  return {
    issueLogin (): string {
      const token = generateCsrfToken()
      dropExpired(loginTokens, Date.now(), limits.ttlMs)
      loginTokens.set(token, Date.now())
      dropOldestBeyond(loginTokens, limits.maxLoginTokens)
      return token
    },

    consumeLogin (submitted: string): boolean {
      const token = findToken(loginTokens, submitted, Date.now(), limits.ttlMs)
      if (token === undefined) return false
      loginTokens.delete(token)
      return true
    },

    issue (sessionKey: string): string {
      const token = generateCsrfToken()
      const bucket = sessionBucket(sessionKey)
      dropExpired(bucket, Date.now(), limits.ttlMs)
      bucket.set(token, Date.now())
      dropOldestBeyond(bucket, limits.maxTokensPerSession)
      return token
    },

    consume (submitted: string, sessionKey: string): boolean {
      const found = findInSession(submitted, sessionKey)
      if (found === undefined) return false
      found.bucket.delete(found.token)
      if (found.bucket.size === 0) sessions.delete(sessionKey)
      return true
    },

    check (submitted: string, sessionKey: string): boolean {
      return findInSession(submitted, sessionKey) !== undefined
    }
  }
}
