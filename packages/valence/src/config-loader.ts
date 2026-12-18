import { join } from 'node:path'
import { ResultAsync, fromThrowable } from '@valencets/resultkit'
import { existsSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import type { DbConfig } from '@valencets/db'
import type { CollectionConfig, LocalizationConfig } from '@valencets/cms'
import type { OnServerContext, RouteConfig } from './define-config.js'
import type { ScheduledPublishSettings } from './publish-scheduler.js'
import { log } from './cli-utils.js'

let tsxRegistered = false

/**
 * Register tsx as the ESM loader for the current process.
 * This enables .ts imports with .js extensions at runtime,
 * which is required for onServer callbacks that import cross-file .ts modules.
 * Idempotent — safe to call multiple times.
 */
export async function registerTsxLoader (): Promise<void> {
  if (tsxRegistered) return
  const { register } = await import('tsx/esm/api')
  register()
  tsxRegistered = true
}

export interface UserConfig {
  readonly collections: ReadonlyArray<CollectionConfig>
  // Only the server settings the request pipeline needs; port and host come from the environment.
  readonly server: {
    readonly maxBodyBytes?: number | undefined
  }
  readonly admin?: {
    readonly requireAuth?: boolean | undefined
  } | undefined
  readonly localization?: LocalizationConfig | undefined
  readonly telemetry?: {
    readonly enabled: boolean
    readonly endpoint: string
    readonly siteId: string
    readonly bufferSize?: number | undefined
    readonly flushIntervalMs?: number | undefined
  } | undefined
  // Preserved from ResolvedValenceConfig so runDev can invoke it.
  readonly onServer?: ((ctx: OnServerContext) => void | Promise<void>) | undefined
  // Preserved from ResolvedValenceConfig — handlers are functions and cannot be
  // serialised through the tsx subprocess, so only populated via direct import.
  readonly routes?: readonly RouteConfig[] | undefined
  // Store definitions — contain mutation server/client functions, only via direct import.
  readonly stores?: readonly import('@valencets/store').StoreInput[] | undefined
  readonly scheduledPublish?: ScheduledPublishSettings | undefined
}

export function loadEnvConfig (): DbConfig | null {
  const envPath = join(process.cwd(), '.env')
  if (existsSync(envPath)) {
    const content = readFileSync(envPath, 'utf-8')
    for (const line of content.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '' || trimmed.startsWith('#')) continue
      const eqIdx = trimmed.indexOf('=')
      if (eqIdx === -1) continue
      const key = trimmed.slice(0, eqIdx)
      const value = trimmed.slice(eqIdx + 1)
      if (!(key in process.env)) {
        process.env[key] = value
      }
    }
  }

  const host = process.env.DB_HOST
  const isDev = process.env.NODE_ENV !== 'production'
  // In dev mode, prefer DB_NAME_DEV if set, otherwise append '_dev' suffix
  const database = isDev
    ? (process.env.DB_NAME_DEV ?? (process.env.DB_NAME ? process.env.DB_NAME + '_dev' : undefined))
    : process.env.DB_NAME
  const username = process.env.DB_USER
  const password = process.env.DB_PASSWORD
  const sslmode = process.env.DB_SSLMODE
  const sslrootcert = readSslRootCert()

  if (!host || !database || !username || !password) return null
  if (sslmode !== undefined && !isDbSslMode(sslmode)) return null

  return {
    host,
    port: Number(process.env.DB_PORT ?? 5432),
    database,
    username,
    password,
    max: 5,
    idle_timeout: 10,
    connect_timeout: 10,
    sslmode,
    sslrootcert
  }
}

function isDbSslMode (value: string | undefined): value is DbConfig['sslmode'] {
  return value === 'disable' || value === 'require' || value === 'verify-ca' || value === 'verify-full'
}

function readSslRootCert (): string | undefined {
  const certFile = process.env.DB_SSLROOTCERT_FILE
  if (certFile) {
    return readFileSync(certFile, 'utf-8')
  }

  return process.env.DB_SSLROOTCERT
}

export async function loadUserConfig (): Promise<UserConfig | null> {
  const configPath = join(process.cwd(), 'valence.config.ts')
  if (!existsSync(configPath)) {
    log('No valence.config.ts found.')
    return null
  }

  // If running under tsx (TS imports work), load directly
  const directImportResult = await ResultAsync.fromPromise(
    import(configPath),
    () => null
  )

  if (directImportResult.isOk()) {
    const mod = directImportResult.value
    const result = mod.default
    if (result && typeof result.isOk === 'function' && result.isOk()) {
      return {
        collections: result.value?.collections ?? [],
        server: { maxBodyBytes: result.value?.server?.maxBodyBytes },
        admin: result.value?.admin,
        localization: result.value?.localization,
        telemetry: result.value?.telemetry,
        scheduledPublish: result.value?.scheduledPublish,
        // onServer, routes, and stores contain functions and can only be
        // preserved via direct import — serialisation through the tsx subprocess would lose them.
        onServer: result.value?.onServer,
        routes: result.value?.routes,
        stores: result.value?.stores
      }
    }
    return null
  }

  // Direct import failed (no tsx loader). Try spawning with tsx.
  return loadViaSubprocess(configPath)
}

const safeJsonParseConfig = fromThrowable(JSON.parse, () => null)

async function loadViaSubprocess (configPath: string): Promise<UserConfig | null> {
  const script = [
    `import('${configPath.replace(/\\/g, '/')}')`,
    '.then(m => {',
    '  const r = m.default;',
    '  if (r && r.isOk && r.isOk()) {',
    '    process.stdout.write(JSON.stringify({',
    '      collections: r.value.collections.map(c => ({',
    '        slug: c.slug, labels: c.labels, auth: c.auth, upload: c.upload,',
    '        timestamps: c.timestamps, versions: c.versions, fields: c.fields',
    '      })),',
    '      server: { maxBodyBytes: r.value.server?.maxBodyBytes },',
    '      admin: r.value.admin,',
    '      localization: r.value.localization,',
    '      telemetry: r.value.telemetry,',
    '      scheduledPublish: r.value.scheduledPublish',
    '    }));',
    '  }',
    '})',
    '.catch(e => { process.stderr.write(e.message); process.exit(1); })'
  ].join('')
  const tsxBin = join(process.cwd(), 'node_modules', '.bin', 'tsx')
  const tsxArgs = ['-e', script]

  const safeExecFileSync = fromThrowable(
    () => existsSync(tsxBin)
      ? execFileSync(tsxBin, tsxArgs, { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'], timeout: 15000 }).toString().trim()
      : execFileSync('npx', ['tsx', ...tsxArgs], { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'], timeout: 15000 }).toString().trim(),
    (e) => e
  )

  const execResult = safeExecFileSync()
  if (execResult.isErr()) {
    const e = execResult.error
    log(`Config load via tsx failed: ${e instanceof Error ? e.message : 'unknown'}`)
    return null
  }

  const output = execResult.value
  if (!output) return null

  const parseResult = safeJsonParseConfig(output)
  if (parseResult.isErr() || parseResult.value === null) return null
  const parsed = parseResult.value as { collections: import('@valencets/cms').CollectionConfig[]; server?: UserConfig['server']; admin?: UserConfig['admin']; localization?: UserConfig['localization']; telemetry?: UserConfig['telemetry']; scheduledPublish?: UserConfig['scheduledPublish'] }

  // Re-hydrate through collection() to get proper CollectionConfig objects.
  // onServer and routes cannot be recovered from the subprocess — functions are not serialisable.
  const { collection: col } = await import('@valencets/cms')
  const collections = parsed.collections.map((c) => col(c))
  return { collections, server: { maxBodyBytes: parsed.server?.maxBodyBytes }, admin: parsed.admin, localization: parsed.localization, telemetry: parsed.telemetry, scheduledPublish: parsed.scheduledPublish }
}
