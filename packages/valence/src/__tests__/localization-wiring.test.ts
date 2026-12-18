import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { okAsync } from '@valencets/resultkit'
import type { CmsConfig } from '@valencets/cms'
import type { UserConfig } from '../config-loader.js'

// `valence dev` and `valence start` must hand the config's localization to
// buildCms; without it the admin and REST API treat localized fields as
// plain columns.

const built: CmsConfig[] = []
let userConfig: UserConfig | null = null

vi.mock('../config-loader.js', () => ({
  registerTsxLoader: vi.fn(async () => {}),
  loadEnvConfig: vi.fn(() => ({
    host: '127.0.0.1',
    port: 1,
    database: 'shop',
    username: 'u',
    password: 'p',
    max: 5,
    idle_timeout: 10,
    connect_timeout: 10
  })),
  loadUserConfig: vi.fn(async () => userConfig)
}))

vi.mock('@valencets/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@valencets/db')>()
  const unsafe = async (): Promise<unknown[]> => []
  return {
    ...actual,
    createPool: vi.fn(() => ({ sql: Object.assign(async () => [], { unsafe, begin: async () => [], end: async () => {} }) })),
    closePool: vi.fn(() => okAsync(undefined))
  }
})

vi.mock('@valencets/cms', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@valencets/cms')>()
  return {
    ...actual,
    buildCms: vi.fn((config: CmsConfig) => {
      built.push(config)
      return actual.buildCms(config)
    })
  }
})

const { collection, field } = await import('@valencets/cms')

const pages = collection({
  slug: 'pages',
  fields: [field.text({ name: 'title', localized: true })]
})

const localization = {
  defaultLocale: 'en',
  locales: [{ code: 'en', label: 'English' }, { code: 'es', label: 'Español' }]
}

async function freePort (): Promise<number> {
  return await new Promise((resolve) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

async function waitFor (check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const savedEnv = { ...process.env }
let projectDir = ''
let lines: string[] = []
let exited: Array<number | undefined> = []
let signalListeners: Map<string, Function[]>

beforeEach(async () => {
  built.length = 0
  exited = []
  lines = []
  projectDir = mkdtempSync(join(tmpdir(), 'valence-locale-'))
  vi.spyOn(process, 'cwd').mockReturnValue(projectDir)
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { exited.push(code) }) as typeof process.exit)
  const capture = (...args: unknown[]): void => { lines.push(args.map(String).join(' ')) }
  vi.spyOn(console, 'log').mockImplementation(capture)
  vi.spyOn(console, 'error').mockImplementation(capture)
  process.env.PORT = String(await freePort())
  process.env.CMS_SECRET = 'test-secret-test-secret-test-secret'
  signalListeners = new Map(['SIGINT', 'SIGTERM'].map((s) => [s, process.listeners(s as NodeJS.Signals)]))
})

afterEach(() => {
  for (const [signal, before] of signalListeners) {
    for (const listener of process.listeners(signal as NodeJS.Signals)) {
      if (!before.includes(listener)) process.removeListener(signal, listener as (...args: unknown[]) => void)
    }
  }
  process.env = { ...savedEnv }
  vi.restoreAllMocks()
  rmSync(projectDir, { recursive: true, force: true })
})

const commands = [
  { name: 'start', signal: 'SIGTERM' },
  { name: 'dev', signal: 'SIGINT' }
] as const

describe.each(commands)('valence $name — localization', ({ name, signal }) => {
  async function boot (): Promise<void> {
    const { runStart, run } = await import('../cli.js')
    if (name === 'start') await runStart()
    else await run(['dev'])
    await waitFor(() => lines.some((l) => l.includes('server running')))
  }

  async function shutDown (): Promise<void> {
    process.emit(signal)
    await waitFor(() => exited.length > 0)
  }

  it('passes the config localization to buildCms', async () => {
    userConfig = { collections: [pages], server: {}, localization }
    await boot()
    expect(built).toHaveLength(1)
    expect(built[0]?.localization).toEqual(localization)
    await shutDown()
  }, 30_000)

  it('passes no localization when the config has none', async () => {
    userConfig = { collections: [pages], server: {} }
    await boot()
    expect(built[0]?.localization).toBeUndefined()
    await shutDown()
  }, 30_000)
})
