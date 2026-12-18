// The admin prints every stored time in UTC, the zone its publish-at input is labelled
// with. Date#toString and toLocaleString use the server's zone and locale instead, so a
// date of 2026-12-01 read on a server in Chicago printed as Nov 30.

// The zone-ful ISO text Postgres and the API hand back, e.g. from a localized JSONB map
const ISO_WITH_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/

function toDate (value: Date | string): Date | null {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function utcTime (iso: string): string {
  const time = iso.slice(11, 19)
  return time.endsWith(':00') ? time.slice(0, 5) : time
}

/** A timestamp (created_at, a revision) as `YYYY-MM-DD HH:MM UTC`, seconds only when set. */
export function formatTimestamp (value: Date | string): string {
  const date = toDate(value)
  if (date === null) return String(value)
  const iso = date.toISOString()
  return `${iso.slice(0, 10)} ${utcTime(iso)} UTC`
}

/**
 * A date field's value: the stored day when it has no time of day (UTC midnight, what
 * a date-only input stores), otherwise the timestamp in UTC.
 */
export function formatDateValue (value: Date | string): string {
  if (typeof value === 'string' && !ISO_WITH_TIME.test(value)) return value
  const date = toDate(value)
  if (date === null) return String(value)
  const iso = date.toISOString()
  return iso.slice(11, 23) === '00:00:00.000' ? iso.slice(0, 10) : formatTimestamp(date)
}

const ZONELESS_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/

// HH:MM, HH:MM:SS or HH:MM:SS.mmm: as short as the stored time allows, so an unchanged save
// writes back the same instant
function inputTime (iso: string): string {
  const millis = iso.slice(19, 23)
  return millis === '.000' ? utcTime(iso) : iso.slice(11, 23)
}

/**
 * The value for the admin's date input: `YYYY-MM-DD` for a day, or a zone-less UTC
 * `YYYY-MM-DDTHH:MM[:SS[.mmm]]` for a datetime-local input when the value has a time of day.
 * Text that is not a date (what an editor typed, shown back after a failed save) passes through.
 */
export function toDateInputValue (value: Date | string): string {
  // A day, a value already in input form, or text that is no date at all
  if (typeof value === 'string' && (ZONELESS_DATE_TIME.test(value) || !ISO_WITH_TIME.test(value))) return value
  const date = toDate(value)
  if (date === null) return String(value)
  const iso = date.toISOString()
  if (iso.slice(11, 23) === '00:00:00.000') return iso.slice(0, 10)
  return `${iso.slice(0, 10)}T${inputTime(iso)}`
}

/** A datetime-local value posted for a date field carries no zone; the admin means UTC. */
export function fromDateInputValue (value: string): string {
  return ZONELESS_DATE_TIME.test(value) ? `${value}Z` : value
}
