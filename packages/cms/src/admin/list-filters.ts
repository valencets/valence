import type { CollectionConfig } from '../schema/collection.js'
import { dateColumnNames, isIsoDate, utcDateText } from '../validation/date-text.js'

const FILTER_PREFIX = 'filter_'

export interface ListFilters {
  /** Keyed by query parameter (`filter_status`), as the list view renders and links them. */
  readonly viewFilters: Record<string, string>
  /** Keyed by column (`_status`), as the query builder filters on them. */
  readonly queryFilters: Record<string, string>
}

// The status filter is named after what the editor sees; the column behind it is `_status`.
function filterColumn (col: CollectionConfig, name: string): string {
  if (name === 'status' && col.versions?.drafts === true) return '_status'
  return name
}

/**
 * Reads `filter_<name>` parameters from a list URL. Names that are not columns of the
 * collection, and values on a date column that are no date, are dropped, so a stale or
 * hand-edited link shows the unfiltered list instead of an empty one from a failed query.
 */
export function readListFilters (col: CollectionConfig, params: URLSearchParams, allowedColumns: ReadonlySet<string>): ListFilters {
  const viewFilters: Record<string, string> = {}
  const queryFilters: Record<string, string> = {}
  const dateColumns = dateColumnNames(col.fields)
  for (const [key, val] of params.entries()) {
    if (!key.startsWith(FILTER_PREFIX) || val === '') continue
    const column = filterColumn(col, key.slice(FILTER_PREFIX.length))
    if (!allowedColumns.has(column)) continue
    const isDate = dateColumns.has(column)
    // Text that is no date would fail the query; a time with no zone means UTC, as in the form
    if (isDate && !isIsoDate(val)) continue
    viewFilters[key] = val
    queryFilters[column] = isDate ? utcDateText(val) : val
  }
  return { viewFilters, queryFilters }
}
