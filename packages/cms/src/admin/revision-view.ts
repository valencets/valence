import { escapeHtml } from './escape.js'
import { formatDateValue, formatTimestamp } from './format-date.js'
import type { FieldConfig } from '../schema/field-types.js'
import { flattenFields } from '../schema/field-utils.js'

interface RevisionSummary {
  readonly id: string
  readonly revision_number: number
  // A Date straight from Postgres
  readonly created_at: string | Date
}

type DiffData = Record<string, string | number | boolean | null>

// A stored document also holds arrays, groups and JSON; the row type above predates that
function asText (value: unknown): string {
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value)
}

export function renderRevisionList (collectionSlug: string, documentId: string, revisions: readonly RevisionSummary[]): string {
  const safeSlug = escapeHtml(collectionSlug)
  const safeId = escapeHtml(documentId)
  const backLink = `<a href="/admin/${safeSlug}/${safeId}/edit" class="action-link">&larr; Back to edit</a>`

  if (revisions.length === 0) {
    return `${backLink}<p class="empty-state">No revisions yet.</p>`
  }

  const rows = revisions.map(r => {
    const date = formatTimestamp(r.created_at)
    return `<tr><td><a href="/admin/${safeSlug}/${safeId}/history/${r.revision_number}">Revision ${r.revision_number}</a></td><td>${escapeHtml(date)}</td></tr>`
  }).join('\n')

  return `${backLink}
<table>
  <thead><tr><th>Revision</th><th>Date</th></tr></thead>
  <tbody>${rows}</tbody>
</table>`
}

// A snapshot holds a date as JSON's ISO text; print it the way the list does, and
// structured values as JSON
function diffValue (value: DiffData[string] | undefined, isDate: boolean): string {
  if (value === null || value === undefined) return ''
  return isDate && typeof value === 'string' && value !== '' ? formatDateValue(value) : asText(value)
}

/** The before/after table of one revision; `fields` lets date fields print in UTC like the list. */
export function renderRevisionDiff (
  collectionSlug: string,
  documentId: string,
  revisionNumber: number,
  oldData: DiffData,
  newData: DiffData,
  fields: readonly FieldConfig[] = []
): string {
  const safeSlug = escapeHtml(collectionSlug)
  const safeId = escapeHtml(documentId)
  const backLink = `<a href="/admin/${safeSlug}/${safeId}/history" class="action-link">&larr; Back to history</a>`

  const dateFields = new Set(flattenFields(fields).filter(f => f.type === 'date').map(f => f.name))
  const allKeys = [...new Set([...Object.keys(oldData), ...Object.keys(newData)])]
  const diffRows = allKeys.map(key => {
    const oldVal = diffValue(oldData[key], dateFields.has(key))
    const newVal = diffValue(newData[key], dateFields.has(key))
    const changed = oldVal !== newVal
    const rowClass = changed ? ' class="diff-changed"' : ''
    return `<tr${rowClass}><td>${escapeHtml(key)}</td><td>${escapeHtml(oldVal)}</td><td>${escapeHtml(newVal)}</td></tr>`
  }).join('\n')

  return `${backLink}
<h3>Revision ${revisionNumber}</h3>
<table class="diff-table">
  <thead><tr><th>Field</th><th>Before</th><th>After</th></tr></thead>
  <tbody>${diffRows}</tbody>
</table>`
}
