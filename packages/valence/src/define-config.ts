import { ok, err } from '@valencets/resultkit'
import type { Result } from '@valencets/resultkit'
import { z } from 'zod'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { DbPool } from '@valencets/db'
import type { CmsInstance, CollectionConfig, LocalizationConfig } from '@valencets/cms'
import { validateCollections } from './validate-collections.js'
import { DEFAULT_ACTION_MAX_BODY_BYTES } from './action.js'
import { resolveScheduledPublish } from './publish-scheduler.js'
import type { StoreInput, StoreState } from '@valencets/store'

export type RouteHandler = (req: IncomingMessage, res: ServerResponse, params: Record<string, string>) => void | Promise<void>

// Loader context passed to route loader functions on GET requests
export interface LoaderContext {
  readonly params: Record<string, string>
  readonly query: URLSearchParams
  readonly req: IncomingMessage
  readonly pool: DbPool
  readonly cms: CmsInstance
  /** The caller's state in a registered store, identity-checked like the
   *  store endpoints; null for unknown stores, unauthorized callers, or an
   *  app without stores. May set a session cookie on the response. */
  readonly readStoreState: (slug: string) => Promise<StoreState | null>
}

// Result returned by a loader function
export interface LoaderResult {
  readonly data?: Record<string, JsonValue> | undefined
  readonly status?: number | undefined
  readonly redirect?: string | undefined
  readonly headers?: Record<string, string> | undefined
}

// Action context passed to route action functions on POST/PUT/DELETE requests
export interface ActionContext {
  readonly params: Record<string, string>
  readonly body: URLSearchParams
  readonly req: IncomingMessage
  readonly pool: DbPool
  readonly cms: CmsInstance
  /** Same as LoaderContext.readStoreState. */
  readonly readStoreState: (slug: string) => Promise<StoreState | null>
}

// Result returned by an action function
export interface ActionResult {
  readonly data?: Record<string, JsonValue> | undefined
  readonly errors?: Record<string, string[]> | undefined
  readonly redirect?: string | undefined
  readonly status?: number | undefined
}

// JSON-serializable value types for loader/action data
export type JsonPrimitive = string | number | boolean | null
export type JsonArray = ReadonlyArray<JsonValue>
export type JsonObject = { readonly [key: string]: JsonValue }
export type JsonValue = JsonPrimitive | JsonArray | JsonObject

export interface RouteConfig {
  readonly path: string
  readonly method?: string | undefined
  readonly handler?: RouteHandler | undefined
  readonly collection?: string | undefined
  readonly type?: 'list' | 'detail' | undefined
  readonly outlet?: string | undefined
  readonly layout?: string | undefined
  readonly loader?: ((ctx: LoaderContext) => Promise<LoaderResult>) | undefined
  readonly action?: ((ctx: ActionContext) => Promise<ActionResult>) | undefined
}

// Passed to onServer so consumers can attach WebSocket upgrade handlers,
// register custom routes, etc., without abandoning `valence dev`.
export interface OnServerContext {
  readonly server: Server
  readonly pool: DbPool
  readonly cms: CmsInstance
  readonly registerRoute: (method: string, path: string, handler: RouteHandler) => void
  /** Reads the caller's store state from inside a registered route handler.
   *  Stores are wired after onServer returns, so call it per request, not
   *  during onServer itself (it answers null until then). */
  readonly readStoreState: (slug: string, req: IncomingMessage, res: ServerResponse) => Promise<StoreState | null>
}

export interface ValenceConfig {
  readonly db: {
    readonly host: string
    readonly port: number
    readonly database: string
    readonly username: string
    readonly password: string
    readonly max?: number | undefined
    readonly idle_timeout?: number | undefined
    readonly connect_timeout?: number | undefined
    readonly query_timeout?: number | undefined
    readonly sslmode?: 'disable' | 'require' | 'verify-ca' | 'verify-full' | undefined
    readonly sslrootcert?: string | undefined
  }
  readonly server: {
    readonly port: number
    readonly host?: string | undefined
    /** Largest form post a loader/action route buffers, in bytes; larger posts get 413. Defaults to 1 MB. */
    readonly maxBodyBytes?: number | undefined
  }
  readonly collections: ReadonlyArray<CollectionConfig>
  /** Per-locale content for fields marked `localized: true`: the admin gets a
   *  locale picker, REST takes `?locale=`, and each such column holds a
   *  JSONB object with one key per locale. */
  readonly localization?: LocalizationConfig | undefined
  readonly telemetry?: {
    readonly enabled: boolean
    readonly endpoint: string
    readonly siteId: string
    readonly bufferSize?: number | undefined
    readonly flushIntervalMs?: number | undefined
  } | undefined
  readonly admin?: {
    readonly pathPrefix?: string | undefined
    readonly requireAuth?: boolean | undefined
  } | undefined
  readonly media?: {
    readonly uploadDir: string
    readonly maxUploadBytes?: number | undefined
  } | undefined
  // Schema-driven stores. Contain mutation server/client functions that
  // are not Zod-serializable — same treatment as onServer and routes.
  readonly stores?: readonly StoreInput[] | undefined
  // Called after CMS is built and before the HTTP server starts listening.
  // Lets consuming apps attach WebSocket upgrade handlers or custom routes.
  readonly onServer?: ((ctx: OnServerContext) => void | Promise<void>) | undefined
  // Schema-driven public routes. Handlers are not Zod-serializable, so
  // routes are extracted before validation and re-attached after resolution.
  readonly routes?: readonly RouteConfig[] | undefined
  // Enable the GraphQL endpoint at POST /graphql. Requires @valencets/graphql installed.
  readonly graphql?: boolean | undefined
  /** Publishes drafts whose `publish_at` has passed. `valence dev` and `valence start`
   *  run it when a collection has `versions: { drafts: true }`; `enabled: false` turns it
   *  off (for example when another process publishes). Checks every 60 s by default;
   *  `intervalMs` takes 1000 (one second) to 86 400 000 (one day). */
  readonly scheduledPublish?: {
    readonly enabled?: boolean | undefined
    readonly intervalMs?: number | undefined
  } | undefined
}

export interface ResolvedValenceConfig {
  readonly db: {
    readonly host: string
    readonly port: number
    readonly database: string
    readonly username: string
    readonly password: string
    readonly max: number
    readonly idle_timeout: number
    readonly connect_timeout: number
    readonly query_timeout?: number | undefined
    readonly sslmode: 'disable' | 'require' | 'verify-ca' | 'verify-full'
    readonly sslrootcert?: string | undefined
  }
  readonly server: {
    readonly port: number
    readonly host: string
    readonly maxBodyBytes: number
  }
  readonly collections: ReadonlyArray<CollectionConfig>
  readonly localization?: LocalizationConfig | undefined
  readonly telemetry?: {
    readonly enabled: boolean
    readonly endpoint: string
    readonly siteId: string
    readonly bufferSize: number
    readonly flushIntervalMs: number
  } | undefined
  readonly admin?: {
    readonly pathPrefix: string
    readonly requireAuth: boolean
  } | undefined
  readonly media?: {
    readonly uploadDir: string
    readonly maxUploadBytes: number
  } | undefined
  // Preserved from ValenceConfig — not validated by Zod since it is a function.
  readonly onServer?: ((ctx: OnServerContext) => void | Promise<void>) | undefined
  // Preserved from ValenceConfig — handlers are functions and not Zod-serializable.
  readonly routes?: readonly RouteConfig[] | undefined
  // Preserved from ValenceConfig — mutation functions are not Zod-serializable.
  readonly stores?: readonly StoreInput[] | undefined
  // Whether GraphQL endpoint is enabled.
  readonly graphql?: boolean | undefined
  readonly scheduledPublish: {
    readonly enabled: boolean
    readonly intervalMs: number
  }
}

export interface ConfigError {
  readonly code: 'INVALID_CONFIG' | 'INVALID_COLLECTION_SLUG' | 'DUPLICATE_COLLECTION_SLUG' | 'INVALID_SLUG_FROM' | 'RESERVED_FIELD_NAME' | 'DUPLICATE_FIELD_NAME' | 'INVALID_RELATION_TO'
  readonly message: string
}

const collectionSchema = z.object({
  slug: z.string(),
  fields: z.array(z.object({}).passthrough()),
  timestamps: z.boolean()
}).passthrough()

const dbSchema = z.object({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  database: z.string().min(1),
  username: z.string().min(1),
  password: z.string().min(1),
  max: z.number().int().min(1).max(100).optional(),
  idle_timeout: z.number().min(0).optional(),
  connect_timeout: z.number().min(0).optional(),
  query_timeout: z.number().min(0).optional(),
  sslmode: z.enum(['disable', 'require', 'verify-ca', 'verify-full']).optional(),
  sslrootcert: z.string().min(1).optional()
}).superRefine((db, ctx) => {
  if ((db.sslmode === 'verify-ca' || db.sslmode === 'verify-full') && db.sslrootcert === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['sslrootcert'],
      message: `sslrootcert is required when sslmode is ${db.sslmode}`
    })
  }
})

// Locale codes end up as JSON keys and in generated SQL, so only plain
// language tags (en, pt-BR, zh-Hant) are accepted.
const LOCALE_CODE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/

const localizationSchema = z.object({
  defaultLocale: z.string().min(1),
  locales: z.array(z.object({
    code: z.string().regex(LOCALE_CODE, 'must be a language tag like en or pt-BR'),
    label: z.string().min(1)
  })),
  fallback: z.boolean().optional()
}).superRefine((loc, ctx) => {
  if (loc.locales.length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['locales'], message: 'localization.locales must contain at least one locale' })
    return
  }
  if (!loc.locales.some((l) => l.code === loc.defaultLocale)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['defaultLocale'], message: `defaultLocale "${loc.defaultLocale}" must be one of the locales` })
  }
})

const configSchema = z.object({
  db: dbSchema,
  server: z.object({
    port: z.number().int().min(1).max(65535),
    host: z.string().min(1).optional(),
    maxBodyBytes: z.number().int().min(1).optional()
  }),
  collections: z.array(collectionSchema),
  localization: localizationSchema.optional(),
  telemetry: z.object({
    enabled: z.boolean(),
    endpoint: z.string().min(1),
    siteId: z.string().min(1),
    bufferSize: z.number().int().min(1).optional(),
    flushIntervalMs: z.number().min(1).optional()
  }).optional(),
  admin: z.object({
    pathPrefix: z.string().optional(),
    requireAuth: z.boolean().optional()
  }).optional(),
  media: z.object({
    uploadDir: z.string().min(1),
    maxUploadBytes: z.number().int().min(1).optional()
  }).optional(),
  scheduledPublish: z.object({
    enabled: z.boolean().optional(),
    // Each check is one UPDATE per drafts collection; under a second is a busy loop. Over a day
    // is not a schedule, and Node runs a delay above 2^31-1 ms (about 24.8 days) every 1 ms.
    intervalMs: z.number().int().min(1000).max(86_400_000).optional()
  }).optional()
})

export function defineConfig (config: ValenceConfig): Result<ResolvedValenceConfig, ConfigError> {
  // Strip onServer, routes, and stores before Zod validation — all contain function
  // values that Zod cannot validate. Preserve them and re-attach after resolution.
  const { onServer, routes, stores, graphql, ...configWithoutCallbacks } = config
  const parsed = configSchema.safeParse(configWithoutCallbacks)

  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) =>
      `${issue.path.join('.')}: ${issue.message}`
    )
    return err({
      code: 'INVALID_CONFIG',
      message: `Invalid Valence config: ${issues.join('; ')}`
    })
  }

  const collectionValidation = validateCollections(config.collections)
  if (collectionValidation.isErr()) {
    const errors = collectionValidation.error
    const firstError = errors[0]
    if (firstError === undefined) {
      return err({ code: 'INVALID_CONFIG', message: 'Collection validation failed with no details.' })
    }
    return err({
      code: firstError.code,
      message: errors.length === 1
        ? firstError.message
        : errors.map((e) => e.message).join('\n')
    })
  }

  const data = parsed.data

  const resolved: ResolvedValenceConfig = {
    db: {
      host: data.db.host,
      port: data.db.port,
      database: data.db.database,
      username: data.db.username,
      password: data.db.password,
      max: data.db.max ?? 10,
      idle_timeout: data.db.idle_timeout ?? 30,
      connect_timeout: data.db.connect_timeout ?? 10,
      query_timeout: data.db.query_timeout,
      sslmode: data.db.sslmode ?? 'disable',
      sslrootcert: data.db.sslrootcert
    },
    server: {
      port: data.server.port,
      host: data.server.host ?? '0.0.0.0',
      maxBodyBytes: data.server.maxBodyBytes ?? DEFAULT_ACTION_MAX_BODY_BYTES
    },
    collections: config.collections,
    localization: data.localization,
    telemetry: data.telemetry
      ? {
          enabled: data.telemetry.enabled,
          endpoint: data.telemetry.endpoint,
          siteId: data.telemetry.siteId,
          bufferSize: data.telemetry.bufferSize ?? 256,
          flushIntervalMs: data.telemetry.flushIntervalMs ?? 10_000
        }
      : undefined,
    admin: data.admin
      ? {
          pathPrefix: data.admin.pathPrefix ?? '/admin',
          requireAuth: data.admin.requireAuth ?? true
        }
      : undefined,
    media: data.media
      ? {
          uploadDir: data.media.uploadDir,
          maxUploadBytes: data.media.maxUploadBytes ?? 10_000_000
        }
      : undefined,
    onServer,
    routes,
    stores,
    graphql,
    scheduledPublish: resolveScheduledPublish(data.scheduledPublish)
  }

  return ok(resolved)
}
