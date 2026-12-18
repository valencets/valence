import type { ResultAsync } from '@valencets/resultkit'
import type { CmsError } from '../schema/types.js'
import type { DbPool } from '@valencets/db'
import type { CollectionRegistry } from '../schema/registry.js'
import type { RestRouteEntry } from '../api/rest-api.js'
import type { IncomingMessage } from 'node:http'
import type { DocumentData } from '../db/query-builder.js'
import { z } from 'zod'
import { sendApiJson, sendErrorJson, sendBodyErrorJson, safeReadBody, safeJsonParse } from '../api/http-utils.js'
import { verifyPassword } from './password.js'
import { createRateLimiter } from './rate-limit.js'
import { parseCookie } from './cookie.js'
import { safeQuery } from '../db/safe-query.js'
import { createSession, validateSession, destroySession, destroyUserSessions, buildSessionCookie, buildExpiredSessionCookie } from './session.js'
import { sanitizeIdentifier, isValidIdentifier } from '../db/sql-sanitize.js'
import { isAuthEnabled } from './auth-config.js'

function isEncrypted (req: IncomingMessage): boolean {
  return !!(req.socket as { encrypted?: boolean }).encrypted
}

interface UserRow {
  readonly id: string
  readonly email: string
  readonly password_hash: string
}

const loginSchema = z.object({
  email: z.string().min(1),
  password: z.string().min(1)
})

export function resolveDisplayField (collections: CollectionRegistry): string {
  for (const col of collections.getAll()) {
    if (!isAuthEnabled(col)) continue
    const display = col.fields.find(
      f => f.type === 'text' && f.name !== 'email' && f.name !== 'password_hash'
    )
    return display?.name ?? 'email'
  }
  return 'email'
}

function queryUser (pool: DbPool, email: string, safeDisplayCol: string): ResultAsync<UserRow | null, CmsError> {
  return safeQuery<UserRow[]>(
    pool,
    `SELECT id, email, password_hash, ${safeDisplayCol} FROM users WHERE email = $1 AND deleted_at IS NULL LIMIT 1`,
    [email]
  ).map(rows => rows[0] ?? null)
}

export function createAuthRoutes (
  pool: DbPool,
  collections: CollectionRegistry
): Map<string, RestRouteEntry> {
  const rawDisplayField = resolveDisplayField(collections)
  const displayField = isValidIdentifier(rawDisplayField) ? rawDisplayField : 'email'
  const safeDisplayCol = sanitizeIdentifier(displayField)
  const routes = new Map<string, RestRouteEntry>()
  const loginLimiter = createRateLimiter({ maxAttempts: 5, windowMs: 900_000 })

  routes.set('/api/users/login', {
    POST: async (req, res) => {
      const bodyResult = await safeReadBody(req)
      if (bodyResult.isErr()) { sendBodyErrorJson(res, bodyResult.error); return }
      const parseResult = await safeJsonParse(bodyResult.value)
      if (parseResult.isErr()) { sendErrorJson(res, parseResult.error.message, 400); return }

      const validation = loginSchema.safeParse(parseResult.value)
      if (!validation.success) {
        const issues = validation.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')
        sendErrorJson(res, `Validation failed: ${issues}`, 400)
        return
      }

      const { email, password } = validation.data

      if (!loginLimiter.check(email)) {
        sendErrorJson(res, 'Too many login attempts', 429)
        return
      }

      const userResult = await queryUser(pool, email, safeDisplayCol)
      if (userResult.isErr()) { sendErrorJson(res, 'Login failed', 401); return }
      const user = userResult.value
      if (!user) {
        // Prevent timing-based user enumeration (NEW-06)
        await verifyPassword(password, '$argon2id$v=19$m=65536,t=3,p=4$dummysalt$dummyhash')
        sendErrorJson(res, 'Invalid credentials', 401)
        return
      }

      const verifyResult = await verifyPassword(password, user.password_hash)
      if (verifyResult.isErr() || !verifyResult.value) {
        sendErrorJson(res, 'Invalid credentials', 401)
        return
      }

      loginLimiter.reset(email)
      // One session per user: if the older ones cannot be ended they stay
      // valid, so do not hand out a new one as if they had been.
      const revoked = await destroyUserSessions(user.id, pool)
      if (revoked.isErr()) { sendErrorJson(res, 'Login failed', 500); return }
      const sessionResult = await createSession(user.id, pool)
      if (sessionResult.isErr()) { sendErrorJson(res, 'Login failed', 500); return }

      const secure = isEncrypted(req)
      const sessionCookie = buildSessionCookie(sessionResult.value, 7200, secure)
      // Set both the HttpOnly session cookie and a JS-readable indicator cookie
      const secureFlag = secure ? '; Secure' : ''
      const indicatorCookie = `cms_authed=1; Path=/; SameSite=Lax${secureFlag}; Max-Age=7200`
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': [sessionCookie, indicatorCookie]
      })
      res.end(JSON.stringify({ user: { id: user.id, email: user.email, [displayField]: Reflect.get(user, displayField) as string | undefined ?? user.email } }))
    }
  })

  // Logout CSRF: SameSite=Lax on the session cookie prevents cross-site POST
  // from sending the cookie, so an attacker's form submission arrives without
  // a session — destroySession is a no-op and the response is harmless.
  // No additional CSRF token is needed for this endpoint.
  routes.set('/api/users/logout', {
    POST: async (req, res) => {
      const cookieHeader = req.headers.cookie ?? ''
      const sessionId = parseCookie(cookieHeader, 'cms_session')
      if (sessionId) {
        // If the row is not soft-deleted the session id still works, so say so
        // and keep the cookie: the client can retry instead of believing it.
        const destroyed = await destroySession(sessionId, pool)
        if (destroyed.isErr()) { sendErrorJson(res, 'Logout failed: the session is still active, try again', 500); return }
      }
      const secure = isEncrypted(req)
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': [buildExpiredSessionCookie(secure), `cms_authed=; Path=/; SameSite=Lax${secure ? '; Secure' : ''}; Max-Age=0`]
      })
      res.end(JSON.stringify({ message: 'Logged out' }))
    }
  })

  routes.set('/api/users/me', {
    GET: async (req, res) => {
      const cookieHeader = req.headers.cookie ?? ''
      const sessionId = parseCookie(cookieHeader, 'cms_session')
      if (!sessionId) { sendErrorJson(res, 'Unauthorized', 401); return }

      const sessionResult = await validateSession(sessionId, pool)
      if (sessionResult.isErr()) { sendErrorJson(res, 'Unauthorized', 401); return }

      const userId = sessionResult.value
      const userResult = await safeQuery<UserRow[]>(
        pool,
        `SELECT id, email, ${safeDisplayCol} FROM users WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
        [userId]
      ).map(rows => rows[0] ?? null)

      if (userResult.isErr() || !userResult.value) {
        sendErrorJson(res, 'User not found', 404)
        return
      }

      const user = userResult.value
      sendApiJson(res, { id: user.id, email: user.email, [displayField]: Reflect.get(user, displayField) as string | undefined ?? user.email } as DocumentData)
    }
  })

  return routes
}
