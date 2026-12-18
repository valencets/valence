import type { FieldConfig } from '../schema/field-types.js'
import { flattenFields } from '../schema/field-utils.js'

// An ISO 8601 date, optionally with a time and zone. Parts are captured so the date can be checked
// against the calendar: V8's Date rolls 2024-02-30 over to March 1 and cannot read a "+05" zone,
// which Postgres reads.
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2})(?::?(\d{2}))?)?)?$/

const DAYS_IN_MONTH = Object.freeze([31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const)

function isLeapYear (year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

function isCalendarDay (year: number, month: number, day: number): boolean {
  const days = month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month - 1]
  return year >= 1 && days !== undefined && day >= 1 && day <= days
}

// Absent parts arrive as undefined and count as 0; Postgres allows zones up to 15:59
function isClockTime (parts: ReadonlyArray<string | undefined>): boolean {
  const [hour, minute, second, zoneHour, zoneMinute] = parts.map(p => Number(p ?? 0))
  return (hour ?? 0) <= 23 && (minute ?? 0) <= 59 && (second ?? 0) <= 59 && (zoneHour ?? 0) <= 15 && (zoneMinute ?? 0) <= 59
}

/** An ISO 8601 date, optionally with a time and zone, that names a real day and time. */
export function isIsoDate (val: string): boolean {
  const match = ISO_DATE.exec(val)
  if (match === null) return false
  const [, year, month, day, ...time] = match
  return isCalendarDay(Number(year), Number(month), Number(day)) && isClockTime(time)
}

// A date and time with no zone, T or space between them
const ZONELESS_DATE_TIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/
const HOUR_ONLY_ZONE = /(:\d{2}(?:\.\d+)?[+-]\d{2})$/

// Timestamp columns every collection may have; filters on them mean UTC as well
const TIMESTAMP_COLUMNS = Object.freeze(['created_at', 'updated_at', 'deleted_at', 'publish_at'] as const)

/**
 * Date text as postgres.js should get it. postgres.js sends a date through new Date(), which
 * cannot read an hour-only zone (spelled +05:00 here) and reads a time with no zone in the
 * server's zone; the admin, REST and publish_at mean UTC, so that time gets a Z.
 */
export function utcDateText (val: string): string {
  return val.replace(HOUR_ONLY_ZONE, '$1:00').replace(ZONELESS_DATE_TIME, '$1T$2Z')
}

/** Names of the date fields (layout children included) and timestamp columns of a collection. */
export function dateColumnNames (fields: readonly FieldConfig[]): Set<string> {
  const names = new Set<string>(TIMESTAMP_COLUMNS)
  for (const f of flattenFields(fields)) {
    if (f.type === 'date') names.add(f.name)
  }
  return names
}

/** The first filter on a date field or timestamp column whose value is no date, or null. */
export function findBadDateFilter (fields: readonly FieldConfig[], filters: Readonly<Record<string, string>>): string | null {
  const dateNames = dateColumnNames(fields)
  for (const [name, val] of Object.entries(filters)) {
    if (dateNames.has(name) && !isIsoDate(val)) return name
  }
  return null
}

/**
 * List filters with each value on a date field or timestamp column read as UTC, so a filter
 * finds a row with the same text it was written with. Other filters pass through.
 */
export function utcDateFilters (fields: readonly FieldConfig[], filters: Readonly<Record<string, string>>): Record<string, string> {
  const dateNames = dateColumnNames(fields)
  const out: Record<string, string> = {}
  for (const [name, val] of Object.entries(filters)) {
    out[name] = dateNames.has(name) ? utcDateText(val) : val
  }
  return out
}
