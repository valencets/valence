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
})
