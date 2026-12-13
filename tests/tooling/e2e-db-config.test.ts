import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const testDir = dirname(fileURLToPath(import.meta.url))
const compose = readFileSync(resolve(testDir, '../../docker-compose.dev.yml'), 'utf-8')
const composePort = Number(/"(\d+):5432"/.exec(compose)?.[1])

// With no PG* variables set, E2E must use the same Postgres as `pnpm db:up` and the
// integration suite, never fall through to whatever database owns localhost:5432.
describe('E2E database settings', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('defaults to the pnpm db:up Postgres when no PG variables are set', async () => {
    vi.stubEnv('PGHOST', undefined)
    vi.stubEnv('PGPORT', undefined)
    vi.stubEnv('PGUSER', undefined)
    vi.stubEnv('PGPASSWORD', undefined)

    const { e2eDbConfig } = await import('../e2e/global-setup.js')
    const config = e2eDbConfig('valence_e2e_test')

    expect(composePort).toBe(55432)
    expect(config.port).toBe(composePort)
    expect(config.host).toBe('localhost')
    expect(config.username).toBe('postgres')
    expect(config.password).toBe('postgres')
  })

  it('follows PGPORT when it is set', async () => {
    vi.stubEnv('PGPORT', '55439')

    const { e2eDbConfig } = await import('../e2e/global-setup.js')

    expect(e2eDbConfig('valence_e2e_test').port).toBe(55439)
  })
})
