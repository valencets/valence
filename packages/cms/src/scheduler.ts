import { ResultAsync } from '@valencets/resultkit'
import type { DbPool } from '@valencets/db'
import type { CollectionRegistry } from './schema/registry.js'
import { isValidIdentifier } from './db/sql-sanitize.js'

// setInterval's largest delay. Node runs any larger delay every 1 ms, which would turn a long
// interval into one UPDATE per drafts collection every millisecond.
const MAX_TIMER_DELAY_MS = 2_147_483_647

export interface SchedulerHandle {
  readonly stop: () => void
}

/** Publishes due drafts every `intervalMs` (at most 2^31-1 ms, about 24.8 days; larger values use that). */
export function startPublishScheduler (
  pool: DbPool,
  collections: CollectionRegistry,
  intervalMs: number = 60_000
): SchedulerHandle {
  // Last error logged per collection: the timer retries every tick, so a
  // lasting failure is logged when it starts or changes, not every minute.
  const lastError = new Map<string, string>()
  const delayMs = Math.min(intervalMs, MAX_TIMER_DELAY_MS)
  const timer = setInterval(() => {
    for (const col of collections.getAll()) {
      if (!col.versions?.drafts) continue
      if (!isValidIdentifier(col.slug)) continue
      // A failed run must not stop the timer (the next tick retries), but it
      // must be visible: otherwise a post stays a draft past its publish
      // time and nothing says why.
      ResultAsync.fromPromise(
        pool.sql.unsafe(
          `UPDATE "${col.slug}" SET "_status" = 'published', "publish_at" = NULL, "updated_at" = NOW() WHERE "_status" = 'draft' AND "publish_at" IS NOT NULL AND "publish_at" <= NOW() AND "deleted_at" IS NULL`,
          []
        ),
        (e) => e instanceof Error ? e.message : String(e)
      ).map((): boolean => {
        const recovered = lastError.delete(col.slug)
        if (recovered) console.log(`  Scheduled publish for "${col.slug}" works again`)
        return recovered
      }).mapErr((message) => {
        if (lastError.get(col.slug) !== message) {
          console.error(`  Scheduled publish failed for "${col.slug}": ${message} (retrying every ${delayMs / 1000}s; logged again only if the error changes)`)
        }
        lastError.set(col.slug, message)
        return message
      })
    }
  }, delayMs)

  return { stop: () => clearInterval(timer) }
}
