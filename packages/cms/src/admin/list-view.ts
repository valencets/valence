import { fromThrowable } from '@valencets/resultkit'
import type { CollectionConfig } from '../schema/collection.js'
import type { FieldConfig, SelectFieldConfig, BooleanFieldConfig } from '../schema/field-types.js'
import { hasLocalizedFields } from '../schema/field-utils.js'
import { escapeHtml } from './escape.js'
import { formatDateValue } from './format-date.js'

// Date and timestamp columns come back from Postgres as Date objects
export interface DocumentRow {
  readonly id: string
  readonly [key: string]: string | number | boolean | Date | null
}

export interface ListViewPagination {
  readonly totalDocs: number
  readonly page: number
  readonly totalPages: number
  readonly hasNextPage: boolean
  readonly hasPrevPage: boolean
}

export interface ListViewLocaleConfig {
  readonly currentLocale: string
  readonly locales: readonly { readonly code: string; readonly label: string }[]
}

export interface ListViewArgs {
  readonly col: CollectionConfig
  readonly docs: readonly DocumentRow[]
  readonly pagination?: ListViewPagination | undefined
  readonly query?: string | undefined
  readonly sort?: string | undefined
  readonly dir?: 'asc' | 'desc' | undefined
  readonly filters?: Record<string, string> | undefined
  readonly viewMode?: 'table' | 'grid' | undefined
  readonly localeConfig?: ListViewLocaleConfig | undefined
  readonly csrfToken?: string | undefined
}

/** The locale the list shows, when the collection is localized and the admin has locales. */
function activeLocale (args: ListViewArgs): string | null {
  if (args.localeConfig === undefined || !hasLocalizedFields(args.col.fields)) return null
  return args.localeConfig.currentLocale
}

function localeHiddenInput (args: ListViewArgs): string {
  const locale = activeLocale(args)
  return locale === null ? '' : `<input type="hidden" name="locale" value="${escapeHtml(locale)}">`
}

function editHref (args: ListViewArgs, safeSlug: string, safeId: string): string {
  const locale = activeLocale(args)
  const query = locale === null ? '' : `?locale=${escapeHtml(encodeURIComponent(locale))}`
  return `/admin/${safeSlug}/${safeId}/edit${query}`
}

function baseParams (args: ListViewArgs): Record<string, string> {
  const p: Record<string, string> = {}
  const locale = activeLocale(args)
  if (locale !== null) p.locale = locale
  if (args.query) p.q = args.query
  if (args.sort) p.sort = args.sort
  if (args.dir) p.dir = args.dir
  if (args.viewMode === 'grid') p.view = 'grid'
  if (args.filters) {
    for (const [k, v] of Object.entries(args.filters)) {
      if (v) p[k] = v
    }
  }
  return p
}

function buildQuery (base: Record<string, string>, overrides: Record<string, string>): string {
  const merged: Record<string, string> = { ...base }
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== '') merged[k] = v
    else delete merged[k]
  }
  return new URLSearchParams(merged).toString()
}

function renderSearchBar (args: ListViewArgs): string {
  const val = escapeHtml(args.query ?? '')
  return `<form method="GET" class="list-search">${localeHiddenInput(args)}
  <input type="search" name="q" value="${val}" placeholder="Search\u2026" class="form-input">
  <button type="submit" class="btn btn-primary">Search</button>
</form>`
}

function sortLink (args: ListViewArgs, fieldName: string, label: string): string {
  const isActive = args.sort === fieldName
  const nextDir = isActive && args.dir === 'asc' ? 'desc' : 'asc'
  const arrow = isActive ? (args.dir === 'asc' ? ' \u25b2' : ' \u25bc') : ''
  const base = baseParams(args)
  const qs = buildQuery(base, { sort: fieldName, dir: nextDir })
  return `<a href="?${qs}">${escapeHtml(label)}${arrow}</a>`
}

function renderSelectFilter (args: ListViewArgs, f: SelectFieldConfig): string {
  const name = `filter_${f.name}`
  const current = args.filters?.[name] ?? ''
  const options = f.options.map(o => {
    const sel = current === o.value ? ' selected' : ''
    return `<option value="${escapeHtml(o.value)}"${sel}>${escapeHtml(o.label)}</option>`
  }).join('')
  return `<label class="list-filter-label">${escapeHtml(f.label ?? f.name)}
  <select name="${escapeHtml(name)}" class="form-select" data-autosubmit>
    <option value="">All</option>
    ${options}
  </select>
</label>`
}

function renderBooleanFilter (args: ListViewArgs, f: BooleanFieldConfig): string {
  const name = `filter_${f.name}`
  const current = args.filters?.[name] ?? ''
  const base = baseParams(args)
  const allQs = buildQuery(base, { [name]: '' })
  const trueQs = buildQuery(base, { [name]: 'true' })
  const falseQs = buildQuery(base, { [name]: 'false' })
  const allClass = current === '' ? ' filter-active' : ''
  const trueClass = current === 'true' ? ' filter-active' : ''
  const falseClass = current === 'false' ? ' filter-active' : ''
  const label = escapeHtml(f.label ?? f.name)
  return `<span class="list-filter-label">${label}:
  <a href="?${allQs}" class="filter-link${allClass}">All</a>
  <a href="?${trueQs}" class="filter-link${trueClass}">Yes</a>
  <a href="?${falseQs}" class="filter-link${falseClass}">No</a>
</span>`
}

function renderStatusFilter (args: ListViewArgs): string {
  const current = args.filters?.['filter_status'] ?? ''
  const base = baseParams(args)
  const allQs = buildQuery(base, { filter_status: '' })
  const draftQs = buildQuery(base, { filter_status: 'draft' })
  const publishedQs = buildQuery(base, { filter_status: 'published' })
  const allClass = current === '' ? ' filter-active' : ''
  const draftClass = current === 'draft' ? ' filter-active' : ''
  const publishedClass = current === 'published' ? ' filter-active' : ''
  return `<span class="list-filter-label">Status:
  <a href="?${allQs}" class="filter-link${allClass}">All</a>
  <a href="?${draftQs}" class="filter-link${draftClass}">Draft</a>
  <a href="?${publishedQs}" class="filter-link${publishedClass}">Published</a>
</span>`
}

function renderFilters (args: ListViewArgs): string {
  const parts: string[] = []
  const isVersioned = args.col.versions?.drafts === true
  if (isVersioned) {
    parts.push(renderStatusFilter(args))
  }
  for (const f of args.col.fields) {
    if (f.type === 'select') parts.push(renderSelectFilter(args, f))
    if (f.type === 'boolean') parts.push(renderBooleanFilter(args, f))
  }
  if (parts.length === 0) return ''
  return `<form method="GET" class="list-filters">${localeHiddenInput(args)}${parts.join('\n')}</form>`
}

function paginationLink (label: string, page: number, args: ListViewArgs, disabled: boolean): string {
  if (disabled) {
    return `<span class="pagination-link" aria-disabled="true">${escapeHtml(label)}</span>`
  }
  const base = baseParams(args)
  const qs = buildQuery(base, { page: String(page) })
  return `<a href="?${qs}" class="pagination-link">${escapeHtml(label)}</a>`
}

function renderPagination (args: ListViewArgs): string {
  const p = args.pagination
  if (p === undefined || p.totalPages <= 1) return ''
  const first = paginationLink('First', 1, args, !p.hasPrevPage)
  const prev = paginationLink('Prev', p.page - 1, args, !p.hasPrevPage)
  const next = paginationLink('Next', p.page + 1, args, !p.hasNextPage)
  const last = paginationLink('Last', p.totalPages, args, !p.hasNextPage)
  return `<nav class="pagination">
  ${first}
  ${prev}
  <span class="pagination-info">Page ${escapeHtml(String(p.page))} of ${escapeHtml(String(p.totalPages))}</span>
  ${next}
  ${last}
</nav>`
}

const safeJsonParseBase = fromThrowable(JSON.parse, () => null)

function safeParseJson (str: string): Record<string, string> | null {
  const result = safeJsonParseBase(str)
  if (result.isErr() || result.value === null) return null
  return result.value as Record<string, string>
}

function renderLocaleSelector (args: ListViewArgs): string {
  const config = args.localeConfig
  if (!config) return ''
  if (!hasLocalizedFields(args.col.fields)) return ''

  const options = config.locales.map(l => {
    const sel = l.code === config.currentLocale ? ' selected' : ''
    return `<option value="${escapeHtml(l.code)}"${sel}>${escapeHtml(l.label)}</option>`
  }).join('')

  return `<select name="locale" class="form-select locale-selector">
    ${options}
  </select>`
}

function resolveRawCell (raw: string | number | boolean | Date | null, localized: boolean | undefined, localeConfig: ListViewLocaleConfig | undefined): string | number | boolean | Date | null {
  if (localized && localeConfig && typeof raw === 'string') {
    const parsed = safeParseJson(raw)
    // Only a locale map; a title that is itself JSON text ("2024", "[1]") shows as written
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return String(parsed[localeConfig.currentLocale] ?? '')
    }
  }
  return raw
}

function resolveCellValue (raw: string | number | boolean | Date | null, f: FieldConfig, localeConfig: ListViewLocaleConfig | undefined): string {
  const value = resolveRawCell(raw, f.localized, localeConfig)
  if (value instanceof Date || (f.type === 'date' && typeof value === 'string' && value !== '')) {
    return formatDateValue(value)
  }
  return String(value ?? '')
}

function resolveDisplayFields (args: ListViewArgs): readonly FieldConfig[] {
  const { col } = args
  const { listFields, displayField } = col.admin ?? {}

  if (listFields !== undefined) {
    const nameToField = new Map(col.fields.map(f => [f.name, f]))
    const resolved = listFields.flatMap(name => {
      const f = nameToField.get(name)
      return f !== undefined ? [f] : []
    })
    if (displayField === undefined) return resolved
    const withoutDisplay = resolved.filter(f => f.name !== displayField)
    const displayF = resolved.find(f => f.name === displayField)
    return displayF !== undefined ? [displayF, ...withoutDisplay] : resolved
  }

  if (displayField !== undefined) {
    const displayF = col.fields.find(f => f.name === displayField)
    const others = col.fields.filter(f => f.name !== displayField).slice(0, 2)
    return displayF !== undefined ? [displayF, ...others] : col.fields.slice(0, 3)
  }

  return col.fields.slice(0, 3)
}

const BulkActionOptions: Record<string, string> = {
  publish: 'Publish',
  unpublish: 'Unpublish',
  delete: 'Delete'
}

function renderBulkActionBar (): string {
  const options = Object.entries(BulkActionOptions).map(([value, label]) =>
    `<option value="${value}">${label}</option>`
  ).join('')
  return `<val-bulk-bar checkbox-selector=".bulk-row-check">
  <select name="action" class="form-select">${options}</select>
  <button type="submit" class="btn btn-primary">Apply</button>
</val-bulk-bar>`
}

function renderBulkForm (args: ListViewArgs, tableHtml: string): string {
  const safeSlug = escapeHtml(args.col.slug)
  const csrfInput = args.csrfToken !== undefined
    ? `<input type="hidden" name="_csrf" value="${escapeHtml(args.csrfToken)}">`
    : ''
  return `<form method="POST" action="/admin/${safeSlug}/bulk">
${csrfInput}
${renderBulkActionBar()}
${tableHtml}
</form>`
}

function renderTable (args: ListViewArgs): string {
  const { col, docs } = args
  const isVersioned = col.versions?.drafts === true
  const displayFields = resolveDisplayFields(args)
  const statusHeader = isVersioned ? '<th>Status</th>' : ''
  const headerCells = displayFields.map(f => {
    const label = f.label ?? f.name
    return `<th>${sortLink(args, f.name, label)}</th>`
  }).join('')
  const rows = docs.map(doc => {
    const cells = displayFields.map(f => {
      const cellValue = resolveCellValue(doc[f.name] ?? null, f, args.localeConfig)
      return `<td>${escapeHtml(cellValue)}</td>`
    }).join('')
    const safeId = escapeHtml(doc.id)
    const safeSlug = escapeHtml(col.slug)
    const statusCell = isVersioned
      ? `<td><span class="status-badge status-${escapeHtml(String(doc._status ?? 'draft'))}">${doc._status === 'published' ? 'Published' : 'Draft'}</span></td>`
      : ''
    const rowCheck = `<td><input type="checkbox" name="ids" value="${safeId}" class="bulk-row-check"></td>`
    return `<tr>${rowCheck}<td><a href="${editHref(args, safeSlug, safeId)}">${safeId.slice(0, 8)}\u2026</a></td>${cells}${statusCell}<td class="actions-cell"><a href="${editHref(args, safeSlug, safeId)}" class="action-link">Edit</a></td></tr>`
  }).join('\n')
  const tableHtml = `<table>
  <thead><tr><th><input type="checkbox" class="bulk-select-all"></th><th>ID</th>${headerCells}${statusHeader}<th>Actions</th></tr></thead>
  <tbody>${rows}</tbody>
</table>`
  return renderBulkForm(args, tableHtml)
}

function renderGrid (args: ListViewArgs): string {
  const { col, docs } = args
  const safeSlug = escapeHtml(col.slug)

  const cards = docs.map(doc => {
    const safeId = escapeHtml(doc.id)
    const filename = escapeHtml(String(doc.storedPath ?? doc.filename ?? ''))
    const alt = escapeHtml(String(doc.altText ?? doc.alt ?? ''))
    const mimeType = String(doc.mimeType ?? '')
    const isImage = mimeType.startsWith('image/')

    const thumbnail = isImage && filename
      ? `<img src="/media/${filename}" alt="${alt}" class="grid-thumb">`
      : `<div class="grid-thumb grid-thumb-file"><span>${escapeHtml(mimeType || 'File')}</span></div>`

    const label = escapeHtml(String(doc.filename ?? doc.id))

    return `<a href="/admin/${safeSlug}/${safeId}/edit" class="grid-card">
      ${thumbnail}
      <span class="grid-label">${label}</span>
    </a>`
  }).join('\n')

  return `<div class="grid-view">${cards}</div>`
}

function renderViewToggle (args: ListViewArgs): string {
  const isUpload = args.col.upload !== undefined && args.col.upload !== false
  if (!isUpload) return ''

  const base = baseParams(args)
  const tableQs = buildQuery(base, { view: 'table' })
  const gridQs = buildQuery(base, { view: 'grid' })
  const tableActive = args.viewMode !== 'grid' ? ' view-toggle-active' : ''
  const gridActive = args.viewMode === 'grid' ? ' view-toggle-active' : ''

  return `<div class="view-toggle">
    <a href="?${tableQs}" class="view-toggle-btn${tableActive}">Table</a>
    <a href="?${gridQs}" class="view-toggle-btn${gridActive}">Grid</a>
  </div>`
}

export function renderListView (args: ListViewArgs): string {
  const { col, docs } = args
  const label = escapeHtml(col.labels?.plural ?? col.slug)
  const safeSlug = escapeHtml(col.slug)
  const singularLabel = escapeHtml(col.labels?.singular ?? col.slug)

  if (docs.length === 0 && !args.query && !args.filters) {
    return `<div class="empty-state"><p>No ${label} found.</p><a href="/admin/${safeSlug}/new">Create one</a></div>`
  }

  const searchBar = renderSearchBar(args)
  const localeSelector = renderLocaleSelector(args)
  const filters = renderFilters(args)
  const viewToggle = renderViewToggle(args)

  const content = args.viewMode === 'grid'
    ? renderGrid(args)
    : (docs.length === 0
        ? `<div class="empty-state"><p>No ${label} found.</p></div>`
        : renderTable(args))

  const pagination = renderPagination(args)

  return `
<div class="list-header">
  ${searchBar}
  ${viewToggle}
  ${localeSelector}
  <a href="/admin/${safeSlug}/new" class="btn btn-primary">New ${singularLabel}</a>
</div>
${filters}
${content}
${pagination}`
}
