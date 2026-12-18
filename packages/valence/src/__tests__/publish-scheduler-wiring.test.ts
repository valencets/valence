import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { okAsync, ResultAsync } from '@valencets/resultkit'
import type { CollectionConfig } from '@valencets/cms'
import type { UserConfig } from '../config-loader.js'

// `publish_at` on a drafts collection did nothing under `valence dev` and
// `valence start`: the cms ships startPublishScheduler, but nothing started
// it. These tests pin the wiring: started when a collection has drafts, not
// when none does or the app opts out, and stopped before the pool closes.

const order: string[] = []
const startedWith: number[] = []
let userConfig: UserConfig | null = null
// During a database outage the scheduler's last query keeps the pool busy until its connect
// timeout, so closing the pool hangs for seconds
let closeHangs = false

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
    closePool: vi.fn(() => {
      order.push('closePool')
      if (closeHangs) return ResultAsync.fromSafePromise(new Promise<undefined>(() => {}))
      return okAsync(undefined)
    })
  }
})

vi.mock('@valencets/cms', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@valencets/cms')>()
  return {
    ...actual,
    startPublishScheduler: vi.fn((_pool: unknown, _collections: unknown, intervalMs: number) => {
      startedWith.push(intervalMs)
      order.push('start')
      return { stop: () => { order.push('stop') } }
    })
  }
})

const { collection, field } = await import('@valencets/cms')

function posts (drafts: boolean): CollectionConfig {
  return collection({
    slug: 'posts',
    fields: [field.text({ name: 'title' })],
    ...(drafts ? { versions: { drafts: true } } : {})
  })
}

function configWith (collections: CollectionConfig[], scheduledPublish?: UserConfig['scheduledPublish']): UserConfig {
  return { collections, server: {}, scheduledPublish }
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
  closeHangs = false
  order.length = 0
  startedWith.length = 0
  exited = []
  lines = []
  projectDir = mkdtempSync(join(tmpdir(), 'valence-sched-'))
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
  // Drop the handlers runDev/runStart added so they do not outlive the test.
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

describe.each(commands)('valence $name — scheduled publish', ({ name, signal }) => {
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

  it('starts the publish scheduler when a collection has drafts', async () => {
    userConfig = configWith([posts(true)])
    await boot()
    expect(startedWith).toEqual([60_000])
    await shutDown()
  }, 30_000)

  it('uses the configured interval', async () => {
    userConfig = configWith([posts(true)], { intervalMs: 5_000 })
    await boot()
    expect(startedWith).toEqual([5_000])
    await shutDown()
  }, 30_000)

  it('does not start it when no collection has drafts', async () => {
    userConfig = configWith([posts(false)])
    await boot()
    expect(startedWith).toEqual([])
    await shutDown()
  }, 30_000)

  it('does not start it when the app opts out', async () => {
    userConfig = configWith([posts(true)], { enabled: false })
    await boot()
    expect(startedWith).toEqual([])
    await shutDown()
  }, 30_000)

  it('stops the scheduler on shutdown, before the pool closes', async () => {
    userConfig = configWith([posts(true)])
    await boot()
    await shutDown()
    expect(exited).toEqual([0])
    const tail = order.slice(order.indexOf('start'))
    expect(tail).toContain('stop')
    expect(tail.indexOf('stop')).toBeLessThan(tail.lastIndexOf('closePool'))
  }, 30_000)

  it('exits within a few seconds when closing the pool hangs', async () => {
    userConfig = configWith([posts(true)])
    await boot()
    closeHangs = true
    const started = Date.now()
    process.emit(signal)
    // Exits after the 2 s pool wait; the slack is for a loaded machine. Before the fix it never exited.
    for (let i = 0; i < 200 && exited.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(exited).toEqual([0])
    expect(Date.now() - started).toBeLessThan(8_000)
  }, 30_000)
})
