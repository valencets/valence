import type { IncomingMessage, ServerResponse } from 'node:http'
import { ResultAsync, err, fromThrowable, ok } from '@valencets/resultkit'
import type { Result } from '@valencets/resultkit'

import type { CmsError } from '../schema/types.js'
import type { DbPool } from '@valencets/db'
import type { CollectionRegistry } from '../schema/registry.js'
import type { RestRouteEntry } from '../api/rest-api.js'
import type { DocumentData, DocumentRow } from '../db/query-builder.js'
import type { FlashMessage } from './flash.js'
import type { CollectionConfig } from '../schema/collection.js'
import { renderAdminLayout } from './layout.js'
import { renderDashboard } from './dashboard.js'
import { renderListView } from './list-view.js'
import type { ListViewPagination } from './list-view.js'
import { readListFilters } from './list-filters.js'
import { utcDateFilters } from '../validation/date-text.js'
import { renderEditView, renderFormFieldsFragment } from './edit-view.js'
import type { EditViewLocaleConfig } from './edit-view.js'
import type { LocalizationConfig } from '../config/cms-config.js'
import type { RelationContext } from './field-renderers.js'
import { createLocalApi } from '../api/local-api.js'
import { createGlobalRegistry } from '../schema/registry.js'
import { hasLocalizedFields } from '../schema/field-utils.js'
import { applyFieldDefaults } from '../schema/field-defaults.js'
import { createSession, validateSession, destroySession, buildSessionCookie, buildExpiredSessionCookie, DEFAULT_SESSION_MAX_AGE } from '../auth/session.js'
import { verifyPassword } from '../auth/password.js'
import { parseCookie } from '../auth/cookie.js'
import { createAdminCsrfStore } from './csrf-store.js'
import { renderLoginPage } from './login-view.js'
import { renderAnalyticsView } from './analytics-view.js'
import { renderRevisionList, renderRevisionDiff } from './revision-view.js'
import { saveRevision, getRevisions, getRevision } from '../db/revision-queries.js'
import { safeQuery } from '../db/safe-query.js'
import { getValidFieldNames, isAllowedField } from '../db/sql-sanitize.js'
import type { PaginatedResult } from '../db/query-types.js'
import { readStringBody, bodyErrorStatus, closeIfTooLarge } from '../api/read-body.js'
import { createRateLimiter } from '../auth/rate-limit.js'
import { generateConditionalSchema, generateConditionalPartialSchema } from '../validation/zod-generator.js'
import { setFlashCookie, readFlash, clearFlashCookie } from './flash.js'
import { decodeAdminForm, toFormSnapshot } from './form-body.js'
import type { AdminFormData, AdminFormValue } from './form-body.js'
import { resolvePublishAt, publishAtFromAdminInput } from '../api/publish-at.js'
import type { PublishAtError, ScheduleIntent } from '../api/publish-at.js'
import { runBeforeValidate } from '../hooks/before-validate.js'
import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { generateNonce, setSecurityHeaders, CSP_NONCE_PLACEHOLDER } from '@valencets/core/server'
import { fileURLToPath } from 'node:url'

export type AdminRouteHandler = (req: IncomingMessage, res: ServerResponse, ctx: Record<string, string>) => Promise<void>

interface AdminOptions {
  readonly requireAuth?: boolean | undefined
  readonly telemetryPool?: DbPool | undefined
  readonly telemetrySiteId?: string | undefined
  readonly sessionMaxAge?: number | undefined
  readonly headTags?: readonly string[] | undefined
  readonly localization?: LocalizationConfig | undefined
}

function wrapWithAuth (pool: DbPool, handler: AdminRouteHandler): AdminRouteHandler {
  return async (req, res, ctx) => {
    const cookieHeader = req.headers.cookie ?? ''
    const sessionId = parseCookie(cookieHeader, 'cms_session')
    if (!sessionId) {
      res.writeHead(302, { Location: '/admin/login' })
      res.end()
      return
    }
    const result = await validateSession(sessionId, pool)
    if (result.isErr()) {
      res.writeHead(302, { Location: '/admin/login' })
      res.end()
      return
    }
    return handler(req, res, ctx)
  }
}

function safeReadFormBody (req: IncomingMessage): ResultAsync<DocumentData, CmsError> {
  return readStringBody(req).map((body) => {
    const params = new URLSearchParams(body)
    const data: Record<string, string> = {}
    for (const [key, value] of params.entries()) {
      data[key] = value
    }
    return data as DocumentData
  })
}

/** A collection's edit form, decoded per field type (multiselect, array, blocks, group). */
function safeReadAdminForm (req: IncomingMessage, col: CollectionConfig): ResultAsync<AdminFormData, CmsError> {
  return readStringBody(req).map((body) => decodeAdminForm(col.fields, new URLSearchParams(body)))
}

/** Raw form params, for forms that repeat a key (bulk `ids` checkboxes). */
function safeReadFormParams (req: IncomingMessage): ResultAsync<URLSearchParams, CmsError> {
  return readStringBody(req).map((body) => new URLSearchParams(body))
}

/** Sends HTML with CSP nonce: generates nonce, replaces placeholders, sets security headers. */
function sendHtml (res: ServerResponse, html: string, statusCode: number = 200): void {
  const nonce = generateNonce()
  const finalHtml = html.replaceAll(CSP_NONCE_PLACEHOLDER, nonce)
  setSecurityHeaders(res, { nonce })
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.setHeader('Content-Length', Buffer.byteLength(finalHtml))
  res.writeHead(statusCode)
  res.end(finalHtml)
}

interface FormSnapshot {
  readonly [key: string]: string
}

/** Strips keys with undefined values from Zod output (e.g. empty date fields parsed as undefined). */
function stripUndefined (data: DocumentData): DocumentData {
  const entries = Object.entries(data).filter((pair): pair is [string, Exclude<DocumentData[string], undefined>] => pair[1] !== undefined)
  return Object.fromEntries(entries) as DocumentData
}

interface AutosaveData {
  readonly data: DocumentData
  readonly unsaved: readonly string[]
}

function formatIssue (issue: { readonly path: readonly PropertyKey[], readonly message: string }): string {
  return `${issue.path.map(String).join('.')}: ${issue.message}`
}

// Autosave runs while the editor types, so a field that does not validate yet (a title cleared
// to retype it) keeps its stored value and the fields that do validate are saved. Writing the
// raw form strings instead sent '' to number and date columns and failed the whole save.
function autosaveData (schema: ReturnType<typeof generateConditionalPartialSchema>, data: DocumentData): Result<AutosaveData, string> {
  const first = schema.safeParse(data)
  if (first.success) return ok({ data: stripUndefined(first.data as DocumentData), unsaved: [] })
  const refused = new Set(first.error.issues.map((issue) => String(issue.path[0] ?? '')))
  const rest = Object.fromEntries(Object.entries(data).filter(([key]) => !refused.has(key)))
  const second = schema.safeParse(rest)
  if (!second.success) return err(second.error.issues.map(formatIssue).join('; '))
  return ok({ data: stripUndefined(second.data as DocumentData), unsaved: first.error.issues.map(formatIssue) })
}

// The form posts publish_at as a zone-less datetime-local value, read as UTC.
function resolveAdminPublishAt (col: CollectionConfig, intent: ScheduleIntent, raw: AdminFormValue | undefined, stored?: unknown): Result<string | null | undefined, PublishAtError> {
  const value = typeof raw === 'string' ? publishAtFromAdminInput(raw) : raw
  return resolvePublishAt({ drafts: col.versions?.drafts === true, intent, value, stored })
}

function withSchedule (data: DocumentData, publishAt: string | null | undefined): DocumentData {
  return publishAt === undefined ? data : { ...data, publish_at: publishAt }
}

interface ScheduledWrite {
  readonly data: DocumentData
  readonly draft: true | undefined
}

// An edit that sets a schedule saves a draft, as PATCH ?draft=true does over REST.
function scheduledWrite (col: CollectionConfig, publish: boolean, raw: AdminFormValue | undefined, data: DocumentData, stored: unknown): Result<ScheduledWrite, PublishAtError> {
  return resolveAdminPublishAt(col, publish ? 'publish' : 'draft', raw, stored).map((publishAt) => ({
    data: withSchedule(data, publishAt),
    draft: typeof publishAt === 'string' ? true : undefined
  }))
}

function renderErrorPage (
  col: CollectionConfig,
  allCollections: readonly CollectionConfig[],
  title: string,
  formData: FormSnapshot,
  csrfToken: string,
  toast: FlashMessage,
  relationContext?: RelationContext,
  localeConfig?: EditViewLocaleConfig
): string {
  const docRow = Object.keys(formData).length > 0
    ? formData as FormSnapshot & { id?: string }
    : null
  const content = renderEditView(col, docRow, csrfToken, relationContext, undefined, localeConfig)
  return renderAdminLayout({ title, content, collections: allCollections, toast })
}

export function createAdminRoutes (
  pool: DbPool,
  collections: CollectionRegistry,
  options: AdminOptions = {}
): Map<string, RestRouteEntry> {
  const wrap = options.requireAuth !== false
    ? (handler: AdminRouteHandler): AdminRouteHandler => wrapWithAuth(pool, handler)
    : (handler: AdminRouteHandler): AdminRouteHandler => handler
  const routes = new Map<string, RestRouteEntry>()
  const allCollections = collections.getAll()
  const headTags = options.headTags
  const globals = createGlobalRegistry()
  const localization = options.localization
  // No `fallback` option on purpose: the admin list always shows the default locale's value
  // where a translation is missing, so an editor can still find and open the untranslated row.
  const api = createLocalApi(pool, collections, globals, localization?.defaultLocale, { locales: localization?.locales.map(l => l.code) })
  const localeCodes = new Set(localization?.locales.map(l => l.code) ?? [])
  const csrf = createAdminCsrfStore()
  const loginLimiter = createRateLimiter({ maxAttempts: 5, windowMs: 900_000 })

  // Admin tokens belong to the session that loaded the page (see csrf-store.ts). With
  // requireAuth: false a browser without a session shares the empty key.
  function sessionKeyOf (req: IncomingMessage): string {
    return parseCookie(req.headers.cookie ?? '', 'cms_session') ?? ''
  }

  function validateCsrf (submitted: string, req: IncomingMessage): boolean {
    return csrf.consume(submitted, sessionKeyOf(req))
  }

  // Autosave posts the edit form's own token every few seconds; using it up would make the
  // editor's Save Draft or Publish answer 403. It still expires with the TTL, is used up by
  // the form submit, and only works in the session that loaded the page.
  function checkCsrfKeep (submitted: string, req: IncomingMessage): boolean {
    return csrf.check(submitted, sessionKeyOf(req))
  }

  /**
   * The locale an admin request works in: `?locale=` when it is a configured locale, else the
   * default. Undefined when localization is off or the collection has no localized fields, so
   * those collections read and write exactly as before.
   */
  function requestLocale (req: IncomingMessage, col: CollectionConfig): string | undefined {
    if (localization === undefined || !hasLocalizedFields(col.fields)) return undefined
    const rawUrl = req.url ?? ''
    const qIndex = rawUrl.indexOf('?')
    const requested = new URLSearchParams(qIndex >= 0 ? rawUrl.slice(qIndex + 1) : '').get('locale') ?? ''
    return localeCodes.has(requested) ? requested : localization.defaultLocale
  }

  function localeConfigFor (locale: string | undefined): EditViewLocaleConfig | undefined {
    if (localization === undefined || locale === undefined) return undefined
    return { currentLocale: locale, defaultLocale: localization.defaultLocale, locales: localization.locales }
  }

  function listUrl (col: CollectionConfig, locale: string | undefined): string {
    return locale === undefined ? `/admin/${col.slug}` : `/admin/${col.slug}?locale=${encodeURIComponent(locale)}`
  }

  function freshCsrfToken (req: IncomingMessage): string {
    return csrf.issue(sessionKeyOf(req))
  }

  function freshLoginToken (): string {
    return csrf.issueLogin()
  }

  // The edit form never posts `_status`, so an error page rebuilt from the
  // submitted form alone showed every document as a draft. Read the stored
  // status instead; never trust one from the request.
  // Only read when the form sent a time: the edit form sends the stored one back.
  async function storedPublishAt (col: CollectionConfig, id: string, raw: AdminFormValue | undefined): Promise<unknown> {
    if (col.versions?.drafts !== true || typeof raw !== 'string' || raw === '') return undefined
    const found = await api.findByID({ collection: col.slug, id, includeDrafts: true })
    return found.match((row) => row?.publish_at, () => undefined)
  }

  async function storedStatus (col: CollectionConfig, id: string): Promise<FormSnapshot> {
    if (col.versions?.drafts !== true) return {}
    const found = await api.findByID({ collection: col.slug, id, includeDrafts: true })
    const status = found.match((row) => row?._status, () => undefined)
    return typeof status === 'string' ? { _status: status } : {}
  }

  async function buildRelationContext (col: CollectionConfig): Promise<RelationContext> {
    const context: Record<string, Array<{ id: string; label: string }>> = {}
    for (const f of col.fields) {
      if (f.type !== 'relation' || !('relationTo' in f)) continue
      const relCol = collections.get(f.relationTo)
      if (relCol.isErr()) continue
      const result = await api.find({ collection: f.relationTo, locale: localization?.defaultLocale })
      const rows = result.match(
        (r) => r as Array<{ id: string; [key: string]: string | number | boolean | null }>,
        () => []
      )
      const displayFieldName = relCol.value.admin?.displayField
      const labelField = displayFieldName
        ? relCol.value.fields.find(rf => rf.name === displayFieldName)
        : relCol.value.fields.find(rf => rf.type === 'text')
      context[f.name] = rows.map(row => ({
        id: String(row.id),
        label: labelField ? String(row[labelField.name] ?? row.id) : String(row.id)
      }))
    }
    return context
  }

  const clientDistDir = resolve(fileURLToPath(new URL('..', import.meta.url)), 'client')

  const ASSET_MIME: Readonly<Record<string, string>> = {
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.woff2': 'font/woff2'
  }

  const BINARY_EXTS = new Set(['.woff2'])

  const safeReadAdminAsset = (filename: string, dir: string = clientDistDir): Result<string | Buffer | null, null> => {
    const safe = basename(filename)
    const ext = safe.slice(safe.lastIndexOf('.'))
    if (ASSET_MIME[ext] === undefined) return ok(null)
    const encoding = BINARY_EXTS.has(ext) ? undefined : 'utf-8'
    return fromThrowable(
      () => readFileSync(resolve(dir, safe), encoding as BufferEncoding),
      () => null
    )()
  }

  function serveAsset (res: ServerResponse, file: string, dir?: string): Promise<void> {
    const result = safeReadAdminAsset(file, dir)
    if (result.isErr() || result.value === null) {
      res.writeHead(404)
      res.end('Not found')
      return Promise.resolve()
    }
    const content = result.value
    const ext = file.slice(file.lastIndexOf('.'))
    const mime = ASSET_MIME[ext] ?? 'application/octet-stream'
    const isHashed = /-.{8}\.(js|css)$/.test(file)
    res.setHeader('Content-Type', mime)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', isHashed || BINARY_EXTS.has(ext) ? 'public, max-age=31536000, immutable' : 'public, no-cache')
    res.setHeader('Content-Length', Buffer.byteLength(content))
    res.writeHead(200)
    res.end(content)
    return Promise.resolve()
  }

  const fontsDir = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fonts')

  // Assets are served publicly — the admin JS/CSS must load before auth is checked
  routes.set('/admin/_assets/:file', {
    GET: (_req, res, ctx) => serveAsset(res, ctx.file ?? '')
  })

  routes.set('/admin/_assets/fonts/:file', {
    GET: (_req, res, ctx) => serveAsset(res, ctx.file ?? '', fontsDir)
  })
  // --- Auth routes (no auth wrap) ---
  routes.set('/admin/login', {
    GET: async (_req, res) => {
      const token = freshLoginToken()
      const html = renderLoginPage({ csrfToken: token })
      sendHtml(res, html)
    },
    POST: async (req, res) => {
      const bodyResult = await safeReadFormBody(req)
      if (bodyResult.isErr()) {
        const token = freshLoginToken()
        const html = renderLoginPage({ error: 'Bad request', csrfToken: token })
        closeIfTooLarge(res, bodyResult.error)
        sendHtml(res, html, bodyErrorStatus(bodyResult.error))
        return
      }
      const formData = bodyResult.value
      const submittedToken = String(formData._csrf ?? '')
      if (!submittedToken || !csrf.consumeLogin(submittedToken)) {
        const token = freshLoginToken()
        const html = renderLoginPage({ error: 'Invalid form submission. Please try again.', csrfToken: token })
        sendHtml(res, html, 403)
        return
      }
      const ip = req.socket.remoteAddress ?? 'unknown'
      if (!loginLimiter.check(ip)) {
        const token = freshLoginToken()
        const html = renderLoginPage({ error: 'Too many login attempts. Please try again later.', csrfToken: token })
        sendHtml(res, html, 429)
        return
      }
      const email = String(formData.email ?? '').trim()
      const password = String(formData.password ?? '')
      if (!email || !password) {
        const token = freshLoginToken()
        const html = renderLoginPage({ error: 'Email and password are required.', csrfToken: token })
        sendHtml(res, html, 400)
        return
      }
      interface UserRow { readonly id: string; readonly password_hash: string }
      const userResult = await safeQuery<UserRow[]>(
        pool,
        'SELECT id, password_hash FROM users WHERE email = $1 AND deleted_at IS NULL LIMIT 1',
        [email]
      )
      if (userResult.isErr()) {
        const token = freshLoginToken()
        const html = renderLoginPage({ error: 'An error occurred. Please try again.', csrfToken: token })
        sendHtml(res, html, 500)
        return
      }
      const user = userResult.value[0]
      if (!user) {
        // Prevent timing-based user enumeration (NEW-06)
        await verifyPassword(password, '$argon2id$v=19$m=65536,t=3,p=4$dummysalt$dummyhash')
        const token = freshLoginToken()
        const html = renderLoginPage({ error: 'Invalid email or password.', csrfToken: token })
        sendHtml(res, html, 401)
        return
      }
      const verifyResult = await verifyPassword(password, user.password_hash)
      if (verifyResult.isErr() || !verifyResult.value) {
        const token = freshLoginToken()
        const html = renderLoginPage({ error: 'Invalid email or password.', csrfToken: token })
        sendHtml(res, html, 401)
        return
      }
      const sessionMaxAge = options.sessionMaxAge ?? DEFAULT_SESSION_MAX_AGE
      const sessionResult = await createSession(user.id, pool, sessionMaxAge)
      if (sessionResult.isErr()) {
        const token = freshLoginToken()
        const html = renderLoginPage({ error: 'Could not create session. Please try again.', csrfToken: token })
        sendHtml(res, html, 500)
        return
      }
      loginLimiter.reset(ip)
      const secure = !!(req.socket as { encrypted?: boolean }).encrypted
      res.setHeader('Set-Cookie', buildSessionCookie(sessionResult.value, sessionMaxAge, secure))
      res.writeHead(302, { Location: '/admin' })
      res.end()
    }
  })

  // Logout CSRF: SameSite=Lax on the session cookie prevents cross-site POST
  // from sending the cookie, so an attacker's form submission arrives without
  // a session — destroySession is a no-op and the redirect is harmless.
  // No additional CSRF token is needed for this endpoint.
  routes.set('/admin/logout', {
    POST: async (req, res) => {
      const cookieHeader = req.headers.cookie ?? ''
      const sessionId = parseCookie(cookieHeader, 'cms_session')
      if (sessionId) {
        // If the row is not soft-deleted the session id still works, so say so
        // and keep the cookie: the logout button on this page can retry.
        const destroyed = await destroySession(sessionId, pool)
        if (destroyed.isErr()) {
          const toast: FlashMessage = { type: 'error', text: 'Logout failed: your session is still active. Try again.' }
          sendHtml(res, renderAdminLayout({ title: 'Log out', content: '', collections: allCollections, toast }), 500)
          return
        }
      }
      const secure = !!(req.socket as { encrypted?: boolean }).encrypted
      res.setHeader('Set-Cookie', buildExpiredSessionCookie(secure))
      res.writeHead(302, { Location: '/admin/login' })
      res.end()
    }
  })

  routes.set('/admin/analytics', {
    GET: wrap(async (_req, res) => {
      if (!options.telemetryPool) {
        const content = renderAnalyticsView(null)
        const html = renderAdminLayout({ title: 'Analytics', content, collections: allCollections, headTags })
        sendHtml(res, html)
        return
      }
      const telPool = options.telemetryPool
      const analyticsResult = await ResultAsync.fromPromise(
        (async () => {
          const { getDailyBreakdowns, getDailyTrend } = await import('@valencets/telemetry/daily-summary-queries')
          const { getEventCategorySummaries, getPageviewsByPath, getDailyEventCounts } = await import('@valencets/telemetry')
          const now = new Date()
          const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)
          const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)
          const siteId = options.telemetrySiteId ?? 'default'
          const trendResult = await getDailyTrend(telPool, siteId, thirtyDaysAgo, now)
          const breakdownResult = await getDailyBreakdowns(telPool, siteId, thirtyDaysAgo, now)
          const trend = trendResult.match(rows => rows, () => [])
          const breakdowns = breakdownResult.match(b => b, () => ({ top_pages: [], top_referrers: [], intent_counts: {} }))
          let sessionCount = 0
          let pageviewCount = 0
          let conversionCount = 0
          for (const row of trend) {
            sessionCount += row.session_count ?? 0
            pageviewCount += row.pageview_count ?? 0
            conversionCount += row.conversion_count ?? 0
          }
          const [eventCategoriesResult, pageviewsByPathResult, dailyEventsResult] = await Promise.all([
            getEventCategorySummaries(telPool, thirtyDaysAgo, now),
            getPageviewsByPath(telPool, sevenDaysAgo, now),
            getDailyEventCounts(telPool, thirtyDaysAgo, now)
          ])
          const eventCategories = eventCategoriesResult.match(rows => rows, () => [])
          const pageviewsByPath = pageviewsByPathResult.match(rows => rows, () => [])
          const dailyEvents = dailyEventsResult.match(rows => rows, () => [])
          return { sessionCount, pageviewCount, conversionCount, topPages: breakdowns.top_pages, topReferrers: breakdowns.top_referrers, eventCategories, pageviewsByPath, dailyEvents }
        })(),
        () => null
      )
      const analyticsData = analyticsResult.isOk() ? analyticsResult.value : null
      const analyticsContent = analyticsData === null ? renderAnalyticsView(null) : renderAnalyticsView(analyticsData)
      const analyticsHtml = renderAdminLayout({ title: 'Analytics', content: analyticsContent, collections: allCollections, headTags })
      sendHtml(res, analyticsHtml)
    })
  })

  routes.set('/admin', {
    GET: wrap(async (_req, res) => {
      const statsPromises = allCollections.map(async (col) => {
        const countResult = await api.count({ collection: col.slug })
        const count = countResult.match((n) => n, () => 0)
        // Localized columns are JSONB; read them as text in the default locale for the labels
        const recentResult = await api.find({ collection: col.slug, limit: 5, locale: localization?.defaultLocale })
        const recent = recentResult.match(
          (rows) => rows as Array<{ id: string; [key: string]: string | number | boolean | Date | null }>,
          () => []
        )
        return {
          slug: col.slug,
          label: col.labels?.plural ?? col.slug,
          count,
          recent,
          hidden: col.admin?.hidden === true ? true : undefined
        }
      })
      const stats = await Promise.all(statsPromises)
      const content = renderDashboard({ stats })
      const html = renderAdminLayout({ title: 'Dashboard', content, collections: allCollections, headTags })
      sendHtml(res, html)
    })
  })

  for (const col of allCollections) {
    routes.set(`/admin/${col.slug}`, {
      GET: wrap(async (req, res) => {
        const cookieHeader = req.headers.cookie ?? ''
        const flash = readFlash(cookieHeader)
        const toast = flash ?? undefined
        if (flash) clearFlashCookie(res)

        const rawUrl = req.url ?? ''
        const qIndex = rawUrl.indexOf('?')
        const qs = qIndex >= 0 ? rawUrl.slice(qIndex + 1) : ''
        const params = new URLSearchParams(qs)

        const query = params.get('q') ?? undefined
        const rawSort = params.get('sort') ?? 'created_at'
        const rawDir = params.get('dir') ?? 'desc'
        const dir: 'asc' | 'desc' = rawDir === 'asc' ? 'asc' : 'desc'
        const page = Math.max(1, parseInt(params.get('page') ?? '1', 10) || 1)
        const perPage = 25

        const allowedFields = getValidFieldNames(col)
        if (!isAllowedField(rawSort, allowedFields)) {
          sendHtml(res, '<p>Invalid sort field</p>', 400)
          return
        }
        const sort = rawSort

        const { viewFilters, queryFilters } = readListFilters(col, params, allowedFields)
        const locale = requestLocale(req, col)
        const isUpload = col.upload !== undefined && col.upload !== false
        const viewMode = isUpload && params.get('view') === 'grid' ? 'grid' : 'table'

        const findArgs = {
          collection: col.slug,
          search: query,
          orderBy: { field: sort, direction: dir },
          page,
          perPage,
          filters: Object.keys(queryFilters).length > 0 ? utcDateFilters(col.fields, queryFilters) : undefined,
          includeDrafts: true,
          locale
        }

        const result = await api.find(findArgs)

        type DocRow = { id: string; [key: string]: string | number | boolean | Date | null }
        let docs: readonly DocRow[] = []
        let pagination: ListViewPagination | undefined

        result.match(
          (value) => {
            if (value !== null && typeof value === 'object' && 'docs' in value) {
              const paged = value as PaginatedResult<DocRow>
              docs = paged.docs
              pagination = {
                totalDocs: paged.totalDocs,
                page: paged.page,
                totalPages: paged.totalPages,
                hasNextPage: paged.hasNextPage,
                hasPrevPage: paged.hasPrevPage
              }
            } else {
              docs = value as DocRow[]
            }
          },
          () => { docs = [] }
        )

        const listCsrfToken = freshCsrfToken(req)
        const content = renderListView({
          col,
          docs,
          pagination,
          query,
          sort,
          dir,
          filters: Object.keys(viewFilters).length > 0 ? viewFilters : undefined,
          viewMode,
          csrfToken: listCsrfToken,
          localeConfig: localeConfigFor(locale)
        })
        const html = renderAdminLayout({
          title: col.labels?.plural ?? col.slug,
          content,
          collections: allCollections,
          headTags,
          toast
        })
        sendHtml(res, html)
      })
    })

    routes.set(`/admin/${col.slug}/new`, {
      GET: wrap(async (req, res) => {
        const token = freshCsrfToken(req)
        const relationContext = await buildRelationContext(col)
        const content = renderEditView(col, null, token, relationContext, undefined, localeConfigFor(requestLocale(req, col)))
        const html = renderAdminLayout({
          title: `New ${col.labels?.singular ?? col.slug}`,
          content,
          collections: allCollections,
          headTags
        })
        sendHtml(res, html)
      }),
      POST: wrap(async (req, res) => {
        const locale = requestLocale(req, col)
        const localeConfig = localeConfigFor(locale)
        const bodyResult = await safeReadAdminForm(req, col)
        if (bodyResult.isErr()) {
          const token = freshCsrfToken(req)
          const html = renderErrorPage(col, allCollections, `New ${col.labels?.singular ?? col.slug}`, {}, token, { type: 'error', text: 'Bad request' }, undefined, localeConfig)
          closeIfTooLarge(res, bodyResult.error)
          sendHtml(res, html, bodyErrorStatus(bodyResult.error))
          return
        }
        const formData = bodyResult.value
        const submittedToken = String(formData._csrf ?? '')
        const { _csrf, _action, ...data } = formData
        if (!submittedToken || !validateCsrf(submittedToken, req)) {
          const token = freshCsrfToken(req)
          const html = renderErrorPage(col, allCollections, `New ${col.labels?.singular ?? col.slug}`, toFormSnapshot(data), token, { type: 'error', text: 'Forbidden: invalid CSRF token' }, undefined, localeConfig)
          sendHtml(res, html, 403)
          return
        }
        const { publish_at: rawPublishAt, ...fields } = data
        // The form carries every field it shows; a default fills only one it left out
        const hooked = await runBeforeValidate(col, applyFieldDefaults(col.fields, fields))
        if (hooked.isErr()) {
          const token = freshCsrfToken(req)
          const html = renderErrorPage(col, allCollections, `New ${col.labels?.singular ?? col.slug}`, toFormSnapshot(data), token, { type: 'error', text: `Error: ${hooked.error.message}` }, undefined, localeConfig)
          sendHtml(res, html, 400)
          return
        }
        const zodSchema = generateConditionalSchema(col.fields, toFormSnapshot(hooked.value))
        const validation = zodSchema.safeParse(hooked.value)
        if (!validation.success) {
          const issues = validation.error.issues.map((i: { path: PropertyKey[], message: string }) => `${i.path.join('.')}: ${i.message}`).join('; ')
          const token = freshCsrfToken(req)
          const html = renderErrorPage(col, allCollections, `New ${col.labels?.singular ?? col.slug}`, toFormSnapshot(data), token, { type: 'error', text: `Validation failed: ${issues}` }, undefined, localeConfig)
          sendHtml(res, html, 400)
          return
        }
        const isDraft = String(_action ?? 'publish') === 'draft'
        const schedule = resolveAdminPublishAt(col, isDraft ? 'draft' : 'publish', rawPublishAt)
        if (schedule.isErr()) {
          const token = freshCsrfToken(req)
          const html = renderErrorPage(col, allCollections, `New ${col.labels?.singular ?? col.slug}`, toFormSnapshot(data), token, { type: 'error', text: `Error: ${schedule.error.message}` }, undefined, localeConfig)
          sendHtml(res, html, 400)
          return
        }
        const createData = withSchedule(stripUndefined(validation.data as DocumentData), schedule.value)
        const result = await api.create({ collection: col.slug, data: createData, draft: isDraft, locale, skipBeforeValidate: true })
        result.match(
          () => {
            setFlashCookie(res, { type: 'success', text: `${col.labels?.singular ?? col.slug} created successfully` })
            res.writeHead(302, { Location: listUrl(col, locale) })
            res.end()
          },
          (err) => {
            const token = freshCsrfToken(req)
            const html = renderErrorPage(col, allCollections, `New ${col.labels?.singular ?? col.slug}`, toFormSnapshot(data), token, { type: 'error', text: `Error: ${err.message}` }, undefined, localeConfig)
            sendHtml(res, html, 400)
          }
        )
      })
    })

    const hasConditionalFields = col.fields.some(f => f.condition !== undefined)
    if (hasConditionalFields) {
      routes.set(`/admin/${col.slug}/new/form-fields`, {
        POST: wrap(async (req, res) => {
          const bodyResult = await safeReadAdminForm(req, col)
          const formData: Record<string, string> = bodyResult.isOk() ? toFormSnapshot(bodyResult.value) : {}
          const relationContext = await buildRelationContext(col)
          const fragment = renderFormFieldsFragment(col, formData, relationContext)
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.setHeader('Content-Length', Buffer.byteLength(fragment))
          res.writeHead(200)
          res.end(fragment)
        })
      })

      routes.set(`/admin/${col.slug}/:id/form-fields`, {
        POST: wrap(async (req, res) => {
          const bodyResult = await safeReadAdminForm(req, col)
          const formData: Record<string, string> = bodyResult.isOk() ? toFormSnapshot(bodyResult.value) : {}
          const relationContext = await buildRelationContext(col)
          const fragment = renderFormFieldsFragment(col, formData, relationContext)
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.setHeader('Content-Length', Buffer.byteLength(fragment))
          res.writeHead(200)
          res.end(fragment)
        })
      })
    }

    routes.set(`/admin/${col.slug}/:id/delete`, {
      POST: wrap(async (req, res, ctx) => {
        const id = ctx.id ?? ''
        const bodyResult = await safeReadFormBody(req)
        if (bodyResult.isErr()) {
          setFlashCookie(res, { type: 'error', text: 'Bad request' })
          closeIfTooLarge(res, bodyResult.error)
          res.writeHead(bodyErrorStatus(bodyResult.error), { Location: `/admin/${col.slug}/${id}/edit` })
          res.end()
          return
        }
        const formData = bodyResult.value
        const submittedToken = String(formData._csrf ?? '')
        if (!submittedToken || !validateCsrf(submittedToken, req)) {
          setFlashCookie(res, { type: 'error', text: 'Forbidden: invalid CSRF token' })
          res.writeHead(403, { Location: `/admin/${col.slug}/${id}/edit` })
          res.end()
          return
        }
        const result = await api.delete({ collection: col.slug, id })
        result.match(
          () => {
            setFlashCookie(res, { type: 'success', text: `${col.labels?.singular ?? col.slug} deleted` })
            res.writeHead(302, { Location: `/admin/${col.slug}` })
            res.end()
          },
          (err) => {
            setFlashCookie(res, { type: 'error', text: err.message })
            res.writeHead(302, { Location: `/admin/${col.slug}/${id}/edit` })
            res.end()
          }
        )
      })
    })

    routes.set(`/admin/${col.slug}/:id/unpublish`, {
      POST: wrap(async (req, res, ctx) => {
        const id = ctx.id ?? ''
        const editUrl = `/admin/${col.slug}/${id}/edit`
        const bodyResult = await safeReadFormBody(req)
        if (bodyResult.isErr()) {
          setFlashCookie(res, { type: 'error', text: 'Bad request' })
          closeIfTooLarge(res, bodyResult.error)
          res.writeHead(bodyErrorStatus(bodyResult.error), { Location: editUrl })
          res.end()
          return
        }
        const submittedToken = String(bodyResult.value._csrf ?? '')
        if (!submittedToken || !validateCsrf(submittedToken, req)) {
          setFlashCookie(res, { type: 'error', text: 'Forbidden: invalid CSRF token' })
          res.writeHead(403, { Location: editUrl })
          res.end()
          return
        }
        const result = await api.unpublish({ collection: col.slug, id })
        setFlashCookie(res, result.isOk()
          ? { type: 'success', text: `${col.labels?.singular ?? col.slug} unpublished` }
          : { type: 'error', text: result.error.message })
        res.writeHead(302, { Location: editUrl })
        res.end()
      })
    })

    routes.set(`/admin/${col.slug}/bulk`, {
      POST: wrap(async (req, res) => {
        const bodyResult = await safeReadFormParams(req)
        if (bodyResult.isErr()) {
          closeIfTooLarge(res, bodyResult.error)
          res.writeHead(bodyErrorStatus(bodyResult.error), { Location: `/admin/${col.slug}` })
          res.end()
          return
        }
        const formParams = bodyResult.value
        const submittedToken = formParams.get('_csrf') ?? ''
        if (!submittedToken || !validateCsrf(submittedToken, req)) {
          res.writeHead(403, { Location: `/admin/${col.slug}` })
          res.end()
          return
        }
        const rawAction = formParams.get('action') ?? ''
        // One checkbox per row, all named `ids`
        const ids: readonly string[] = formParams.getAll('ids').filter(id => id !== '')

        const BULK_HANDLERS: Record<string, (id: string) => ResultAsync<DocumentRow, CmsError>> = {
          delete: (id) => api.delete({ collection: col.slug, id }),
          publish: (id) => api.update({ collection: col.slug, id, data: {}, publish: true }),
          unpublish: (id) => api.unpublish({ collection: col.slug, id })
        }
        const handler = BULK_HANDLERS[rawAction]
        if (!handler) {
          res.writeHead(400, { Location: `/admin/${col.slug}` })
          res.end()
          return
        }
        const results = await Promise.all(ids.map(handler))
        const successCount = results.filter(r => r.isOk()).length
        setFlashCookie(res, { type: 'success', text: `${successCount} item${successCount === 1 ? '' : 's'} updated` })
        res.writeHead(302, { Location: `/admin/${col.slug}` })
        res.end()
      })
    })

    const editTitle = `Edit ${col.labels?.singular ?? col.slug}`
    routes.set(`/admin/${col.slug}/:id/edit`, {
      GET: wrap(async (req, res, ctx) => {
        const id = ctx.id ?? ''
        // Read raw: the form picks the locale's own value, never another locale's fallback
        const docResult = await api.findByID({ collection: col.slug, id, includeDrafts: true })
        const doc = docResult.match(
          (row) => row as { id: string, [key: string]: string | number | boolean | null | undefined } | null,
          () => null
        )
        if (!doc) {
          sendHtml(res, 'Not found', 404)
          return
        }
        const token = freshCsrfToken(req)
        const relationContext = await buildRelationContext(col)
        const content = renderEditView(col, doc, token, relationContext, undefined, localeConfigFor(requestLocale(req, col)))
        const html = renderAdminLayout({
          title: `Edit ${col.labels?.singular ?? col.slug}`,
          content,
          collections: allCollections,
          headTags
        })
        sendHtml(res, html)
      }),
      POST: wrap(async (req, res, ctx) => {
        const id = ctx.id ?? ''
        const locale = requestLocale(req, col)
        const localeConfig = localeConfigFor(locale)
        const bodyResult = await safeReadAdminForm(req, col)
        if (bodyResult.isErr()) {
          const token = freshCsrfToken(req)
          const html = renderErrorPage(col, allCollections, editTitle, { id, ...await storedStatus(col, id) }, token, { type: 'error', text: 'Bad request' }, undefined, localeConfig)
          closeIfTooLarge(res, bodyResult.error)
          sendHtml(res, html, bodyErrorStatus(bodyResult.error))
          return
        }
        const formData = bodyResult.value
        const submittedToken = String(formData._csrf ?? '')
        const { _csrf, _action, ...data } = formData
        if (!submittedToken || !validateCsrf(submittedToken, req)) {
          const token = freshCsrfToken(req)
          const html = renderErrorPage(col, allCollections, editTitle, { id, ...toFormSnapshot(data), ...await storedStatus(col, id) }, token, { type: 'error', text: 'Forbidden: invalid CSRF token' }, undefined, localeConfig)
          sendHtml(res, html, 403)
          return
        }
        const { publish_at: rawPublishAt, ...fields } = data
        const hooked = await runBeforeValidate(col, fields, id)
        if (hooked.isErr()) {
          const token = freshCsrfToken(req)
          const html = renderErrorPage(col, allCollections, editTitle, { id, ...toFormSnapshot(data), ...await storedStatus(col, id) }, token, { type: 'error', text: `Error: ${hooked.error.message}` }, undefined, localeConfig)
          sendHtml(res, html, 400)
          return
        }
        const zodSchema = generateConditionalPartialSchema(col.fields, toFormSnapshot(hooked.value))
        const validation = zodSchema.safeParse(hooked.value)
        if (!validation.success) {
          const issues = validation.error.issues.map((i: { path: PropertyKey[], message: string }) => `${i.path.join('.')}: ${i.message}`).join('; ')
          const token = freshCsrfToken(req)
          const html = renderErrorPage(col, allCollections, editTitle, { id, ...toFormSnapshot(data), ...await storedStatus(col, id) }, token, { type: 'error', text: `Validation failed: ${issues}` }, undefined, localeConfig)
          sendHtml(res, html, 400)
          return
        }
        const shouldPublish = String(_action ?? '') === 'publish'
        const write = scheduledWrite(col, shouldPublish, rawPublishAt, stripUndefined(validation.data as DocumentData), await storedPublishAt(col, id, rawPublishAt))
        if (write.isErr()) {
          const token = freshCsrfToken(req)
          const html = renderErrorPage(col, allCollections, editTitle, { id, ...toFormSnapshot(data), ...await storedStatus(col, id) }, token, { type: 'error', text: `Error: ${write.error.message}` }, undefined, localeConfig)
          sendHtml(res, html, 400)
          return
        }
        const result = await api.update({ collection: col.slug, id, data: write.value.data, publish: shouldPublish || undefined, draft: write.value.draft, locale, skipBeforeValidate: true })
        if (result.isErr()) {
          const token = freshCsrfToken(req)
          const html = renderErrorPage(col, allCollections, editTitle, { id, ...toFormSnapshot(data), ...await storedStatus(col, id) }, token, { type: 'error', text: `Error: ${result.error.message}` }, undefined, localeConfig)
          sendHtml(res, html, 400)
          return
        }
        // The document is saved either way; a lost revision only gets a
        // different message, so the editor knows the history has a gap.
        const label = col.labels?.singular ?? col.slug
        const revision = await saveRevision(pool, col.slug, id, result.value as Record<string, string | number | boolean | null>)
        setFlashCookie(res, revision.match(
          (): FlashMessage => ({ type: 'success', text: `${label} updated successfully` }),
          (e): FlashMessage => ({ type: 'error', text: `${label} updated, but its revision could not be saved: ${e.message}` })
        ))
        res.writeHead(302, { Location: listUrl(col, locale) })
        res.end()
      })
    })

    routes.set(`/admin/${col.slug}/:id/history`, {
      GET: wrap(async (_req, res, ctx) => {
        const id = ctx.id ?? ''
        const result = await getRevisions(pool, col.slug, id)
        const revisions = result.match(rows => rows, () => [])
        const content = renderRevisionList(col.slug, id, revisions)
        const html = renderAdminLayout({
          title: `History — ${col.labels?.singular ?? col.slug}`,
          content,
          collections: allCollections,
          headTags
        })
        sendHtml(res, html)
      })
    })

    routes.set(`/admin/${col.slug}/:id/history/:rev`, {
      GET: wrap(async (_req, res, ctx) => {
        const id = ctx.id ?? ''
        const rev = parseInt(ctx.rev ?? '0', 10)
        const currentResult = await getRevision(pool, col.slug, id, rev)
        const current = currentResult.match(r => r, () => null)
        const prevResult = rev > 1
          ? await getRevision(pool, col.slug, id, rev - 1)
          : null
        const prev = prevResult?.match(r => r, () => null) ?? null
        const oldData = prev?.data ?? {}
        const newData = current?.data ?? {}
        const content = renderRevisionDiff(col.slug, id, rev, oldData, newData, col.fields)
        const html = renderAdminLayout({
          title: `Revision ${rev} — ${col.labels?.singular ?? col.slug}`,
          content,
          collections: allCollections,
          headTags
        })
        sendHtml(res, html)
      })
    })

    if (col.versions?.drafts === true) {
      routes.set(`/admin/${col.slug}/:id/autosave`, {
        POST: wrap(async (req, res, ctx) => {
          const id = ctx.id ?? ''
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          const bodyResult = await safeReadAdminForm(req, col)
          if (bodyResult.isErr()) {
            closeIfTooLarge(res, bodyResult.error)
            res.writeHead(bodyErrorStatus(bodyResult.error))
            res.end(JSON.stringify({ success: false, error: 'Bad request' }))
            return
          }
          const formData = bodyResult.value
          const submittedToken = String(formData._csrf ?? '')
          if (!submittedToken || !checkCsrfKeep(submittedToken, req)) {
            res.writeHead(403)
            res.end(JSON.stringify({ success: false, error: 'Invalid CSRF token' }))
            return
          }
          if ((await storedStatus(col, id))._status === 'published') {
            res.writeHead(409)
            res.end(JSON.stringify({ success: false, error: 'Autosave is off for published documents; submit the form to keep your changes' }))
            return
          }
          // Autosave saves content only; the schedule changes through Save Draft and its checks.
          const { _csrf, publish_at: _publishAt, ...data } = formData
          const hooked = await runBeforeValidate(col, data, id)
          if (hooked.isErr()) {
            res.writeHead(400)
            res.end(JSON.stringify({ success: false, error: hooked.error.message }))
            return
          }
          const zodSchema = generateConditionalPartialSchema(col.fields, toFormSnapshot(hooked.value))
          const parsed = autosaveData(zodSchema, hooked.value as DocumentData)
          if (parsed.isErr()) {
            res.writeHead(400)
            res.end(JSON.stringify({ success: false, error: parsed.error }))
            return
          }
          const { data: saveData, unsaved } = parsed.value
          // The reply names what was left as stored so the editor sees it before leaving
          const reply = unsaved.length > 0 ? { unsaved } : {}
          if (Object.keys(saveData).length === 0) {
            res.writeHead(200)
            res.end(JSON.stringify({ success: true, savedAt: new Date().toISOString(), ...reply }))
            return
          }
          const result = await api.update({ collection: col.slug, id, data: saveData, locale: requestLocale(req, col), skipBeforeValidate: true })
          result.match(
            () => {
              const savedAt = new Date().toISOString()
              res.writeHead(200)
              res.end(JSON.stringify({ success: true, savedAt, ...reply }))
            },
            (err) => {
              res.writeHead(500)
              res.end(JSON.stringify({ success: false, error: err.message }))
            }
          )
        })
      })
    }
  }

  return routes
}
