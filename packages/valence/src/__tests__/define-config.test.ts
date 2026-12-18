import { describe, it, expect } from 'vitest'
import { defineConfig } from '../define-config.js'
import type { ValenceConfig, RouteConfig } from '../define-config.js'

const minimalConfig: ValenceConfig = {
  db: {
    host: 'localhost',
    port: 5432,
    database: 'myapp',
    username: 'app',
    password: 'secret'
  },
  server: {
    port: 3000
  },
  collections: []
}

describe('defineConfig', () => {
  it('returns Ok for minimal valid config', () => {
    const result = defineConfig(minimalConfig)
    expect(result.isOk()).toBe(true)
  })

  it('resolved config has db pool settings with defaults', () => {
    const result = defineConfig(minimalConfig)
    const resolved = result.unwrap()
    expect(resolved.db.max).toBe(10)
    expect(resolved.db.idle_timeout).toBe(30)
    expect(resolved.db.connect_timeout).toBe(10)
    expect(resolved.db.sslmode).toBe('disable')
  })

  it('resolved config has server host defaulting to 0.0.0.0', () => {
    const result = defineConfig(minimalConfig)
    const resolved = result.unwrap()
    expect(resolved.server.host).toBe('0.0.0.0')
  })

  it('resolved config caps action form posts at 1 MB by default', () => {
    const resolved = defineConfig(minimalConfig).unwrap()
    expect(resolved.server.maxBodyBytes).toBe(1_048_576)
  })

  it('keeps a configured server.maxBodyBytes', () => {
    const resolved = defineConfig({ ...minimalConfig, server: { port: 3000, maxBodyBytes: 4096 } }).unwrap()
    expect(resolved.server.maxBodyBytes).toBe(4096)
  })

  it('returns Err for a server.maxBodyBytes below 1', () => {
    const result = defineConfig({ ...minimalConfig, server: { port: 3000, maxBodyBytes: 0 } })
    expect(result.isErr()).toBe(true)
  })

  it('returns Err for missing db', () => {
    const result = defineConfig({ server: { port: 3000 }, collections: [] } as never)
    expect(result.isErr()).toBe(true)
  })

  it('returns Err for missing server', () => {
    const result = defineConfig({
      db: { host: 'localhost', port: 5432, database: 'x', username: 'x', password: 'x' },
      collections: []
    } as never)
    expect(result.isErr()).toBe(true)
  })

  it('accepts optional telemetry config', () => {
    const result = defineConfig({
      ...minimalConfig,
      telemetry: {
        enabled: true,
        endpoint: '/api/telemetry',
        siteId: 'my-site'
      }
    })
    expect(result.isOk()).toBe(true)
    expect(result.unwrap().telemetry?.enabled).toBe(true)
  })

  it('accepts optional admin config', () => {
    const result = defineConfig({
      ...minimalConfig,
      admin: {
        pathPrefix: '/admin',
        requireAuth: true
      }
    })
    expect(result.isOk()).toBe(true)
    expect(result.unwrap().admin?.pathPrefix).toBe('/admin')
  })

  it('accepts optional media config', () => {
    const result = defineConfig({
      ...minimalConfig,
      media: {
        uploadDir: './uploads',
        maxUploadBytes: 10_000_000
      }
    })
    expect(result.isOk()).toBe(true)
  })

  it('returns Err for invalid server port', () => {
    const result = defineConfig({
      ...minimalConfig,
      server: { port: 0 }
    })
    expect(result.isErr()).toBe(true)
  })

  it('passes through collections array', () => {
    const result = defineConfig(minimalConfig)
    expect(result.unwrap().collections).toEqual([])
  })

  it('defaults telemetry to undefined when not provided', () => {
    const result = defineConfig(minimalConfig)
    expect(result.unwrap().telemetry).toBeUndefined()
  })

  it('preserves verified SSL config in resolved db settings', () => {
    const result = defineConfig({
      ...minimalConfig,
      db: {
        ...minimalConfig.db,
        sslmode: 'verify-full',
        sslrootcert: '-----BEGIN CERTIFICATE-----\nca\n-----END CERTIFICATE-----'
      }
    })
    expect(result.isOk()).toBe(true)
    const resolved = result.unwrap()
    expect(resolved.db.sslmode).toBe('verify-full')
    expect(resolved.db.sslrootcert).toContain('BEGIN CERTIFICATE')
  })

  it('rejects verify-ca without sslrootcert', () => {
    const result = defineConfig({
      ...minimalConfig,
      db: {
        ...minimalConfig.db,
        sslmode: 'verify-ca'
      }
    })
    expect(result.isErr()).toBe(true)
    if (result.isErr()) {
      expect(result.error.code).toBe('INVALID_CONFIG')
    }
  })

  it('rejects verify-full without sslrootcert', () => {
    const result = defineConfig({
      ...minimalConfig,
      db: {
        ...minimalConfig.db,
        sslmode: 'verify-full'
      }
    })
    expect(result.isErr()).toBe(true)
    if (result.isErr()) {
      expect(result.error.code).toBe('INVALID_CONFIG')
    }
  })

  it('rejects empty db password', () => {
    const result = defineConfig({
      ...minimalConfig,
      db: {
        ...minimalConfig.db,
        password: ''
      }
    })
    expect(result.isErr()).toBe(true)
    if (result.isErr()) {
      expect(result.error.code).toBe('INVALID_CONFIG')
    }
  })
})

describe('defineConfig collection validation', () => {
  it('rejects invalid collection slug', () => {
    const result = defineConfig({
      ...minimalConfig,
      collections: [
        { slug: 'Bad Slug', fields: [], timestamps: true }
      ]
    })
    expect(result.isErr()).toBe(true)
    if (result.isErr()) {
      expect(result.error.code).toBe('INVALID_COLLECTION_SLUG')
    }
  })

  it('rejects duplicate collection slugs', () => {
    const result = defineConfig({
      ...minimalConfig,
      collections: [
        { slug: 'posts', fields: [], timestamps: true },
        { slug: 'posts', fields: [], timestamps: true }
      ]
    })
    expect(result.isErr()).toBe(true)
    if (result.isErr()) {
      expect(result.error.code).toBe('DUPLICATE_COLLECTION_SLUG')
    }
  })

  it('rejects slugFrom referencing non-existent field', () => {
    const result = defineConfig({
      ...minimalConfig,
      collections: [
        {
          slug: 'posts',
          fields: [
            { type: 'slug' as const, name: 'slug', slugFrom: 'missing-field' }
          ],
          timestamps: true
        }
      ]
    })
    expect(result.isErr()).toBe(true)
    if (result.isErr()) {
      expect(result.error.code).toBe('INVALID_SLUG_FROM')
    }
  })

  it('accepts valid collection with proper slug and slugFrom', () => {
    const result = defineConfig({
      ...minimalConfig,
      collections: [
        {
          slug: 'blog-posts',
          fields: [
            { type: 'text' as const, name: 'title' },
            { type: 'slug' as const, name: 'slug', slugFrom: 'title' }
          ],
          timestamps: true
        }
      ]
    })
    expect(result.isOk()).toBe(true)
  })
})

describe('defineConfig routes', () => {
  it('accepts routes with collection and type', () => {
    const result = defineConfig({
      ...minimalConfig,
      routes: [{ path: '/blog', collection: 'posts', type: 'list' }]
    })
    expect(result.isOk()).toBe(true)
  })

  it('passes routes through to resolved config', () => {
    const routes: readonly RouteConfig[] = [
      { path: '/blog', collection: 'posts', type: 'list' },
      { path: '/blog/:slug', collection: 'posts', type: 'detail' }
    ]
    const result = defineConfig({ ...minimalConfig, routes })
    const resolved = result.unwrap()
    expect(resolved.routes).toEqual(routes)
  })

  it('routes defaults to undefined when not provided', () => {
    const result = defineConfig(minimalConfig)
    expect(result.unwrap().routes).toBeUndefined()
  })

  it('preserves handler function through defineConfig', () => {
    const handler = (): void => { /* noop */ }
    const routes: readonly RouteConfig[] = [
      { path: '/custom', method: 'GET', handler }
    ]
    const result = defineConfig({ ...minimalConfig, routes })
    expect(result.isOk()).toBe(true)
    const resolved = result.unwrap()
    expect(resolved.routes?.[0]?.handler).toBe(handler)
  })

  it('accepts route with method, path, and collection', () => {
    const result = defineConfig({
      ...minimalConfig,
      routes: [{ path: '/api/posts', method: 'GET', collection: 'posts', type: 'list' }]
    })
    expect(result.isOk()).toBe(true)
  })

  it('accepts route with only path (minimal route)', () => {
    const result = defineConfig({
      ...minimalConfig,
      routes: [{ path: '/about' }]
    })
    expect(result.isOk()).toBe(true)
  })
})

describe('defineConfig graphql option', () => {
  it('accepts graphql: true', () => {
    const result = defineConfig({
      ...minimalConfig,
      graphql: true
    })
    expect(result.isOk()).toBe(true)
  })

  it('preserves graphql: true in resolved config', () => {
    const result = defineConfig({
      ...minimalConfig,
      graphql: true
    })
    expect(result.unwrap().graphql).toBe(true)
  })

  it('accepts graphql: false', () => {
    const result = defineConfig({
      ...minimalConfig,
      graphql: false
    })
    expect(result.isOk()).toBe(true)
  })

  it('graphql defaults to undefined when not provided', () => {
    const result = defineConfig(minimalConfig)
    expect(result.unwrap().graphql).toBeUndefined()
  })

  it('backward compat: defineConfig without graphql still works', () => {
    const result = defineConfig(minimalConfig)
    expect(result.isOk()).toBe(true)
  })
})

describe('defineConfig stores', () => {
  it('accepts config with stores array', () => {
    const result = defineConfig({
      ...minimalConfig,
      stores: [
        {
          slug: 'counter',
          scope: 'session',
          fields: [{ type: 'number' as const, name: 'count', default: 0 }],
          mutations: {
            increment: {
              input: [{ type: 'number' as const, name: 'amount' }],
              server: async ({ state, input }) => {
                state.count = (state.count as number) + (input.amount as number)
              }
            }
          }
        }
      ]
    })
    expect(result.isOk()).toBe(true)
  })

  it('passes stores through to resolved config', () => {
    const storeConfig = {
      slug: 'cart',
      scope: 'session' as const,
      fields: [{ type: 'text' as const, name: 'status' }],
      mutations: {}
    }
    const result = defineConfig({
      ...minimalConfig,
      stores: [storeConfig]
    })
    expect(result.isOk()).toBe(true)
    if (result.isOk()) {
      expect(result.value.stores).toHaveLength(1)
      expect(result.value.stores![0]!.slug).toBe('cart')
    }
  })

  it('stores default to undefined when not provided', () => {
    const result = defineConfig(minimalConfig)
    expect(result.isOk()).toBe(true)
    if (result.isOk()) {
      expect(result.value.stores).toBeUndefined()
    }
  })

  it('backward compat: defineConfig without stores still works', () => {
    const result = defineConfig(minimalConfig)
    expect(result.isOk()).toBe(true)
  })
})

describe('defineConfig scheduledPublish', () => {
  it('is on by default and checks every minute', () => {
    const resolved = defineConfig(minimalConfig).unwrap()
    expect(resolved.scheduledPublish).toEqual({ enabled: true, intervalMs: 60_000 })
  })

  it('keeps an opt-out and a configured interval', () => {
    const resolved = defineConfig({ ...minimalConfig, scheduledPublish: { enabled: false, intervalMs: 5_000 } }).unwrap()
    expect(resolved.scheduledPublish).toEqual({ enabled: false, intervalMs: 5_000 })
  })

  it('returns Err for an interval below one second', () => {
    const result = defineConfig({ ...minimalConfig, scheduledPublish: { intervalMs: 10 } })
    expect(result.isErr()).toBe(true)
  })

  // Node runs a setInterval delay above 2^31-1 ms (about 24.8 days) every 1 ms instead
  it('returns Err for an interval above one day', () => {
    const thirtyDays = 30 * 24 * 60 * 60 * 1000
    expect(defineConfig({ ...minimalConfig, scheduledPublish: { intervalMs: thirtyDays } }).isErr()).toBe(true)
    expect(defineConfig({ ...minimalConfig, scheduledPublish: { intervalMs: 86_400_001 } }).isErr()).toBe(true)
    expect(defineConfig({ ...minimalConfig, scheduledPublish: { intervalMs: 86_400_000 } }).isOk()).toBe(true)
  })
})
