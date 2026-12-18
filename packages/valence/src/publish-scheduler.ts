import { startPublishScheduler } from '@valencets/cms'
import type { CollectionRegistry, SchedulerHandle } from '@valencets/cms'
import type { DbPool } from '@valencets/db'

export const DEFAULT_PUBLISH_INTERVAL_MS = 60_000

export interface ScheduledPublishSettings {
  readonly enabled?: boolean | undefined
  readonly intervalMs?: number | undefined
}

export interface ResolvedScheduledPublish {
  readonly enabled: boolean
  readonly intervalMs: number
}

// On unless the app says otherwise: a drafts collection exposes publish_at,
// and a date that silently does nothing is worse than a timer.
export function resolveScheduledPublish (settings: ScheduledPublishSettings | undefined): ResolvedScheduledPublish {
  return {
    enabled: settings?.enabled ?? true,
    intervalMs: settings?.intervalMs ?? DEFAULT_PUBLISH_INTERVAL_MS
  }
}

// Without this, `publish_at` on a drafts collection was stored and never
// acted on: the cms ships the timer but leaves starting it to the app.
export function startScheduledPublish (
  pool: DbPool,
  collections: CollectionRegistry,
  settings: ScheduledPublishSettings | undefined,
  logFn: (msg: string) => void
): SchedulerHandle | undefined {
  if (settings?.enabled === false) return undefined
  const slugs = collections.getAll().filter((c) => c.versions?.drafts === true).map((c) => c.slug)
  if (slugs.length === 0) return undefined
  const intervalMs = settings?.intervalMs ?? DEFAULT_PUBLISH_INTERVAL_MS
  logFn(`Scheduled publish: checking ${slugs.join(', ')} every ${intervalMs / 1000}s`)
  return startPublishScheduler(pool, collections, intervalMs)
}
