import { ok, err } from '@valencets/resultkit'
import type { Result } from '@valencets/resultkit'
import type { DbPool } from '@valencets/db'
import type { CollectionConfig } from '../schema/collection.js'
import type { GlobalConfig } from '../schema/global.js'
import type { CollectionRegistry, GlobalRegistry } from '../schema/registry.js'
import type { LocalApi } from '../api/local-api.js'
import type { Plugin, PluginHooks } from './plugin.js'
import type { CmsError } from '../schema/types.js'
import { CmsErrorCode } from '../schema/types.js'
import type { RestRouteEntry } from '../api/rest-api.js'
import { createCollectionRegistry, createGlobalRegistry } from '../schema/registry.js'
import { createLocalApi } from '../api/local-api.js'
import { createRestRoutes } from '../api/rest-api.js'
import { createAdminRoutes } from '../admin/admin-routes.js'
import { injectAuthFields, isAuthEnabled } from '../auth/auth-config.js'
import { createAuthRoutes } from '../auth/auth-routes.js'
import { isUploadEnabled, injectMediaFields } from '../media/media-config.js'
import { createServeHandler } from '../media/serve-handler.js'
import { createMediaUploadRoute } from '../media/upload-route.js'
import { createLocalStorage } from '../media/storage-adapter.js'
import { generateOpenApiSpec } from '../api/openapi.js'

export interface LocaleConfig {
  readonly code: string
  readonly label: string
}

export interface LocalizationConfig {
  readonly defaultLocale: string
  readonly locales: readonly LocaleConfig[]
  /** Left out or true: a read in a locale with no value gets the default locale's value. False: it gets null. The admin always falls back, so editors can find untranslated rows. */
  readonly fallback?: boolean | undefined
}

export interface CmsConfig {
  readonly db: DbPool
  readonly secret: string
  readonly collections: readonly CollectionConfig[]
  readonly globals?: readonly GlobalConfig[] | undefined
  readonly plugins?: readonly Plugin[] | undefined
  readonly uploadDir?: string | undefined
  readonly requireAuth?: boolean | undefined
  readonly telemetryPool?: DbPool | undefined
  readonly telemetrySiteId?: string | undefined
  readonly sessionMaxAge?: number | undefined
  /** Raw HTML strings injected into admin &lt;head&gt;. Trusted developer config — MUST NOT contain user input. */
  readonly headTags?: readonly string[] | undefined
  readonly localization?: LocalizationConfig | undefined
}

export interface CmsInstance {
  readonly api: LocalApi
  readonly collections: CollectionRegistry
  readonly globals: GlobalRegistry
  readonly restRoutes: Map<string, RestRouteEntry>
  readonly adminRoutes: Map<string, RestRouteEntry>
  readonly pluginHooks: readonly PluginHooks[]
  /** The `localization` this instance was built with (after plugins), for APIs mounted beside it that must check a locale. */
  readonly localization?: LocalizationConfig | undefined
}

export function buildCms (inputConfig: CmsConfig): Result<CmsInstance, CmsError> {
  const plugins = inputConfig.plugins ?? []
  const pluginHooks: PluginHooks[] = []

  const config = plugins.reduce<CmsConfig>((cfg, plugin) => {
    if (typeof plugin === 'function') return plugin(cfg)
    if (plugin.hooks) pluginHooks.push(plugin.hooks)
    return plugin.transform(cfg)
  }, inputConfig)

  if (config.localization) {
    if (config.localization.locales.length === 0) {
      return err({ code: CmsErrorCode.INVALID_INPUT, message: 'localization.locales must contain at least one locale' })
    }
    const localeExists = config.localization.locales.some(l => l.code === config.localization?.defaultLocale)
    if (!localeExists) {
      return err({ code: CmsErrorCode.INVALID_INPUT, message: `defaultLocale "${config.localization.defaultLocale}" must exist in the locales array` })
    }
  }

  const collections = createCollectionRegistry()
  const globals = createGlobalRegistry()

  for (const col of config.collections) {
    const prepared = injectMediaFields(injectAuthFields(col))
    const result = collections.register(prepared)
    if (result.isErr()) return err(result.error)
  }

  if (config.globals) {
    for (const g of config.globals) {
      const result = globals.register(g)
      if (result.isErr()) return err(result.error)
    }
  }

  const api = createLocalApi(config.db, collections, globals, config.localization?.defaultLocale, { fallback: config.localization?.fallback, locales: config.localization?.locales.map(l => l.code) })
  const restRoutes = createRestRoutes(config.db, collections, globals, config.localization)
  const adminRoutes = createAdminRoutes(config.db, collections, { requireAuth: config.requireAuth, telemetryPool: config.telemetryPool, telemetrySiteId: config.telemetrySiteId, sessionMaxAge: config.sessionMaxAge, headTags: config.headTags, localization: config.localization })

  const hasAuthCollection = config.collections.some(c => isAuthEnabled(c))
  if (hasAuthCollection) {
    const authRoutes = createAuthRoutes(config.db, collections)
    for (const [path, entry] of authRoutes) {
      restRoutes.set(path, entry)
    }
  }

  if (config.uploadDir) {
    const hasUploadCollection = config.collections.some(c => isUploadEnabled(c))
    if (hasUploadCollection) {
      const serveHandler = createServeHandler(config.uploadDir)
      const uploadRoute = createMediaUploadRoute({
        pool: config.db,
        collections,
        api,
        uploadDir: config.uploadDir,
        storage: createLocalStorage(config.uploadDir)
      })

      // Upload requires a valid session: only signed-in users may upload files
      restRoutes.set('/media/upload', { POST: async (req, res) => { await uploadRoute(req, res) } })

      // Serve is public — media files are embedded in public-facing pages and must be
      // accessible without authentication (e.g. <img> tags, og:image meta, PDF downloads).
      restRoutes.set('/media/:filename', {
        GET: async (req, res) => { await serveHandler(req, res) }
      })
    }
  }

  restRoutes.set('/api/docs', {
    GET: async (_req, res) => {
      const spec = generateOpenApiSpec(collections)
      const body = JSON.stringify(spec, null, 2)
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
      res.end(body)
    }
  })

  return ok({
    api,
    collections,
    globals,
    restRoutes,
    adminRoutes,
    pluginHooks,
    localization: config.localization
  })
}
