import type { FieldConfig } from '../schema/field-types.js'
import { flattenFields } from '../schema/field-utils.js'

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

/**
 * List filters with each value on a date field or timestamp column read as UTC, so a filter
 * finds a row with the same text it was written with. Other filters pass through.
 */
export function utcDateFilters (fields: readonly FieldConfig[], filters: Readonly<Record<string, string>>): Record<string, string> {
  const dateNames = new Set<string>(TIMESTAMP_COLUMNS)
  for (const f of flattenFields(fields)) {
    if (f.type === 'date') dateNames.add(f.name)
  }
  const out: Record<string, string> = {}
  for (const [name, val] of Object.entries(filters)) {
    out[name] = dateNames.has(name) ? utcDateText(val) : val
  }
  return out
}
