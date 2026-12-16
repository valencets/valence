import { describe, it, expect, vi, afterEach } from 'vitest'
import { startPublishScheduler } from '../scheduler.js'
import { createCollectionRegistry } from '../schema/registry.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'
import { makeMockPool } from './test-helpers.js'
import type { MockSql } from './test-helpers.js'

// A scheduled publish that failed used to leave no trace: the post stayed a
// draft past its publish time and nothing in the logs said why.

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('startPublishScheduler() failures', () => {
  it('logs the collection and the database error when a scheduled publish fails', async () => {
    vi.useFakeTimers()
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')) })
    const pool = makeMockPool()
    vi.mocked((pool.sql as MockSql).unsafe).mockImplementation(() => Promise.reject(new Error('column "publish_at" does not exist')))
    const registry = createCollectionRegistry()
    registry.register(collection({ slug: 'posts', fields: [field.text({ name: 'title' })], versions: { drafts: true } }))
    const handle = startPublishScheduler(pool, registry, 1000)

    await vi.advanceTimersByTimeAsync(1000)
    handle.stop()

    const line = errors.join('\n')
    expect(line).toContain('posts')
    expect(line).toContain('column "publish_at" does not exist')
  })

  it('stays quiet when the scheduled publish works', async () => {
    vi.useFakeTimers()
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const pool = makeMockPool()
    const registry = createCollectionRegistry()
    registry.register(collection({ slug: 'posts', fields: [field.text({ name: 'title' })], versions: { drafts: true } }))
    const handle = startPublishScheduler(pool, registry, 1000)

    await vi.advanceTimersByTimeAsync(1000)
    handle.stop()

    expect(error).not.toHaveBeenCalled()
  })

  // The scheduler retries every tick (60 s by default); a lasting failure
  // used to print the same line every minute and bury everything else.
  it('logs a lasting failure once, not on every tick', async () => {
    vi.useFakeTimers()
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const pool = makeMockPool()
    vi.mocked((pool.sql as MockSql).unsafe).mockImplementation(() => Promise.reject(new Error('relation "posts" does not exist')))
    const registry = createCollectionRegistry()
    registry.register(collection({ slug: 'posts', fields: [field.text({ name: 'title' })], versions: { drafts: true } }))
    const handle = startPublishScheduler(pool, registry, 1000)

    await vi.advanceTimersByTimeAsync(5000)
    handle.stop()

    expect(error).toHaveBeenCalledTimes(1)
  })

  it('logs again when the error changes, and after the collection recovered', async () => {
    vi.useFakeTimers()
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')) })
    const logs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')) })
    const outcomes = ['first', 'first', 'second', 'second', 'ok', 'second']
    let tick = 0
    const pool = makeMockPool()
    vi.mocked((pool.sql as MockSql).unsafe).mockImplementation(() => {
      const outcome = outcomes[tick++] ?? 'ok'
      return outcome === 'ok' ? Promise.resolve([]) : Promise.reject(new Error(outcome))
    })
    const registry = createCollectionRegistry()
    registry.register(collection({ slug: 'posts', fields: [field.text({ name: 'title' })], versions: { drafts: true } }))
    const handle = startPublishScheduler(pool, registry, 1000)

    await vi.advanceTimersByTimeAsync(6000)
    handle.stop()

    expect(errors).toHaveLength(3)
    expect(errors[0]).toContain('first')
    expect(errors[1]).toContain('second')
    expect(errors[2]).toContain('second')
    expect(logs.join('\n')).toContain('posts')
  })

  it('keeps failures of different collections apart', async () => {
    vi.useFakeTimers()
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const pool = makeMockPool()
    vi.mocked((pool.sql as MockSql).unsafe).mockImplementation(() => Promise.reject(new Error('same error')))
    const registry = createCollectionRegistry()
    registry.register(collection({ slug: 'posts', fields: [field.text({ name: 'title' })], versions: { drafts: true } }))
    registry.register(collection({ slug: 'articles', fields: [field.text({ name: 'title' })], versions: { drafts: true } }))
    const handle = startPublishScheduler(pool, registry, 1000)

    await vi.advanceTimersByTimeAsync(3000)
    handle.stop()

    expect(error).toHaveBeenCalledTimes(2)
  })

  // The timer runs at most every 2^31-1 ms; the log must name the delay it
  // really waits, not the larger interval it was given.
  it('names the capped retry delay when the interval is longer than the timer allows', async () => {
    vi.useFakeTimers()
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')) })
    const pool = makeMockPool()
    vi.mocked((pool.sql as MockSql).unsafe).mockImplementation(() => Promise.reject(new Error('down')))
    const registry = createCollectionRegistry()
    registry.register(collection({ slug: 'posts', fields: [field.text({ name: 'title' })], versions: { drafts: true } }))
    const handle = startPublishScheduler(pool, registry, 3_000_000_000)

    await vi.advanceTimersByTimeAsync(2_147_483_647)
    handle.stop()

    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('retrying every 2147483.647s')
  })
})
