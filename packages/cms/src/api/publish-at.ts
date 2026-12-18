import { ok, err } from '@valencets/resultkit'
import type { Result } from '@valencets/resultkit'
import { z } from 'zod'

export const PublishAtErrorCode = Object.freeze({
  NOT_VERSIONED: 'NOT_VERSIONED',
  INVALID_DATE: 'INVALID_DATE',
  NOT_FUTURE: 'NOT_FUTURE',
  CONFLICTS_WITH_PUBLISH: 'CONFLICTS_WITH_PUBLISH',
  NEEDS_DRAFT: 'NEEDS_DRAFT'
} as const)

export type PublishAtErrorCode = typeof PublishAtErrorCode[keyof typeof PublishAtErrorCode]

export interface PublishAtError {
  readonly code: PublishAtErrorCode
  readonly message: string
}

/**
 * What the write does to the document's status: saves a draft, publishes it
 * now, or leaves the status as it is (a PATCH with neither flag).
 */
export type ScheduleIntent = 'draft' | 'publish' | 'keep'

export interface PublishAtRequest {
  /** The collection has `versions: { drafts: true }`. */
  readonly drafts: boolean
  readonly intent: ScheduleIntent
  /** The raw `publish_at` the caller sent; `undefined` when absent. */
  readonly value: unknown
  /** The `publish_at` already saved on the document, if any. Sending it back
   *  unchanged (to the minute) keeps it, even once it has passed. */
  readonly stored?: unknown
  readonly now?: Date | undefined
}

const MESSAGES: Readonly<Record<PublishAtErrorCode, string>> = Object.freeze({
  NOT_VERSIONED: 'publish_at needs a collection with versions: { drafts: true }',
  INVALID_DATE: 'publish_at must be an ISO 8601 date and time with a time zone, like 2027-01-31T09:00:00Z',
  NOT_FUTURE: 'publish_at must be in the future; to publish now, publish without it',
  CONFLICTS_WITH_PUBLISH: 'publish_at schedules a draft and cannot go with a publish; clear it to publish now',
  NEEDS_DRAFT: 'publish_at schedules a draft: send it with ?draft=true'
})

// Zod checks the calendar too (no February 30th); a zone is required so the
// time means the same thing on every server.
const isoWithZone = z.iso.datetime({ offset: true })

function fail (code: PublishAtErrorCode): Result<never, PublishAtError> {
  return err({ code, message: MESSAGES[code] })
}

function parseFutureTime (value: unknown, now: Date): Result<string, PublishAtError> {
  const parsed = isoWithZone.safeParse(value)
  if (!parsed.success) return fail(PublishAtErrorCode.INVALID_DATE)
  const at = new Date(parsed.data)
  if (Number.isNaN(at.getTime())) return fail(PublishAtErrorCode.INVALID_DATE)
  // A time that has passed would publish on the next scheduler tick, up to a
  // minute later: almost always a time zone slip, never what "schedule" means.
  if (at.getTime() <= now.getTime()) return fail(PublishAtErrorCode.NOT_FUTURE)
  return ok(at.toISOString())
}

function storedInstant (stored: unknown): Date | undefined {
  const at = stored instanceof Date ? stored : typeof stored === 'string' ? new Date(stored) : undefined
  return at !== undefined && !Number.isNaN(at.getTime()) ? at : undefined
}

// The admin form shows the schedule to the minute and sends it back on every
// save; once that time has passed the future-only check would refuse every save.
function unchangedSchedule (value: unknown, stored: unknown): string | undefined {
  const at = storedInstant(stored)
  const parsed = isoWithZone.safeParse(value)
  if (at === undefined || !parsed.success) return undefined
  const minute = (d: Date): number => Math.floor(d.getTime() / 60_000)
  return minute(new Date(parsed.data)) === minute(at) ? at.toISOString() : undefined
}

/**
 * Decides what a write stores in `publish_at`: `undefined` leaves the column
 * alone, `null` clears it, a string is the UTC ISO time to publish at.
 * Publishing by hand clears any schedule; the stored time sent back unchanged
 * is kept as it is. Whoever may make the write may set
 * the schedule: the route's own access check runs before this.
 */
export function resolvePublishAt (args: PublishAtRequest): Result<string | null | undefined, PublishAtError> {
  if (!args.drafts) {
    return args.value === undefined ? ok(undefined) : fail(PublishAtErrorCode.NOT_VERSIONED)
  }
  if (args.value === undefined) return ok(args.intent === 'publish' ? null : undefined)
  if (args.value === null) return ok(null)
  if (args.intent === 'publish') return fail(PublishAtErrorCode.CONFLICTS_WITH_PUBLISH)
  if (args.intent === 'keep') return fail(PublishAtErrorCode.NEEDS_DRAFT)
  const unchanged = unchangedSchedule(args.value, args.stored)
  if (unchanged !== undefined) return ok(unchanged)
  return parseFutureTime(args.value, args.now ?? new Date())
}

const LOCAL_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/

/**
 * A `datetime-local` input has no zone; the admin labels it UTC and reads it
 * as UTC. Empty clears the schedule, absent leaves it alone, anything else
 * passes through for `resolvePublishAt` to reject.
 */
export function publishAtFromAdminInput (raw: string | undefined): string | null | undefined {
  if (raw === undefined) return undefined
  if (raw === '') return null
  if (!LOCAL_DATETIME.test(raw)) return raw
  return raw.length === 16 ? `${raw}:00Z` : `${raw}Z`
}

/** The admin input's value for a stored or submitted schedule (UTC, minutes). */
export function toPublishAtInputValue (raw: unknown): string {
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? '' : raw.toISOString().slice(0, 16)
  if (typeof raw !== 'string' || raw === '') return ''
  if (LOCAL_DATETIME.test(raw)) return raw.slice(0, 16)
  const at = new Date(raw)
  return Number.isNaN(at.getTime()) ? raw : at.toISOString().slice(0, 16)
}
