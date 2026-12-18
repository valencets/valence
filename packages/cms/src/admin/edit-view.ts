import { fromThrowable } from '@valencets/resultkit'
import type { CollectionConfig } from '../schema/collection.js'
import type { FieldConfig } from '../schema/field-types.js'
import { CSP_NONCE_PLACEHOLDER } from '@valencets/core/server'
import { renderFieldInput } from './field-renderers.js'
import type { RelationContext } from './field-renderers.js'
import { escapeHtml } from './escape.js'
import { toFormValue } from './form-body.js'
import { toPublishAtInputValue } from '../api/publish-at.js'
import { flattenFields, hasLocalizedFields } from '../schema/field-utils.js'
import { defaultFormValues } from '../schema/field-defaults.js'

// JSONB columns (array, blocks, multiselect, group, json) come back as arrays and objects.
type DocValue = string | number | boolean | Date | null | undefined | readonly unknown[] | { readonly [key: string]: unknown }

interface DocRow {
  readonly id?: string | undefined
  readonly [key: string]: DocValue
}

function renderStatusBadge (status: string | null, publishAt: string): string {
  if (status === null) return ''
  const scheduled = status !== 'published' && publishAt !== ''
    ? ` · Scheduled for ${escapeHtml(publishAt.replace('T', ' '))} UTC`
    : ''
  const label = status === 'published' ? 'Published' : `Draft${scheduled}`
  return `<span class="status-badge status-${escapeHtml(status)}">${label}</span>`
}

// datetime-local has no zone, so the label says UTC and the server reads it as
// UTC: the same time for every editor, whatever their browser's zone.
function renderPublishAtInput (value: string): string {
  return `<label class="form-field publish-at-field"><span>Publish at (UTC)</span><input class="form-input" type="datetime-local" name="publish_at" value="${escapeHtml(value)}"><small>Save Draft with a time and the draft is published then. Clear it to publish by hand.</small></label>`
}

function renderActionButtons (isVersioned: boolean, isNew: boolean): string {
  if (isVersioned) {
    return `<div class="form-actions">
      <button type="submit" name="_action" value="draft" class="btn">Save Draft</button>
      <button type="submit" name="_action" value="publish" class="btn btn-primary">Publish</button>
    </div>`
  }
  return `<button type="submit" class="btn btn-primary">${isNew ? 'Create' : 'Save'}</button>`
}

function renderUnpublishForm (col: CollectionConfig, doc: DocRow, csrfField: string): string {
  const slug = escapeHtml(col.slug)
  const id = escapeHtml(String(doc.id ?? ''))
  return `<form action="/admin/${slug}/${id}/unpublish" method="POST" style="display:inline;">
      ${csrfField}
      <button type="submit" class="btn btn-ghost-danger">Unpublish</button>
    </form>`
}

function renderDeleteScript (nonce: string | undefined): string {
  const nonceAttr = nonce ? ` nonce="${nonce}"` : ' nonce="' + CSP_NONCE_PLACEHOLDER + '"'
  return `<script${nonceAttr}>
      (function () {
        var trigger = document.querySelector('.delete-trigger')
        var dialog = document.getElementById('delete-dialog')
        var cancel = document.getElementById('delete-cancel')
        var confirm = document.getElementById('delete-confirm')
        var form = document.getElementById('delete-form')
        if (trigger && dialog) trigger.addEventListener('click', function () { dialog.show() })
        if (cancel && dialog) cancel.addEventListener('click', function () { dialog.close() })
        if (confirm && form) confirm.addEventListener('click', function () { form.submit() })
      })()
    </script>`
}

function renderDangerZone (col: CollectionConfig, doc: DocRow, csrfField: string, nonce: string | undefined, isVersioned: boolean, status: string | null): string {
  const slug = escapeHtml(col.slug)
  const id = escapeHtml(String(doc.id ?? ''))
  const label = escapeHtml(col.labels?.singular ?? col.slug)

  const unpublishHtml = isVersioned && status === 'published'
    ? renderUnpublishForm(col, doc, csrfField)
    : ''

  return `
  <div class="edit-danger-zone">
    ${unpublishHtml}
    <form id="delete-form" action="/admin/${slug}/${id}/delete" method="POST" style="display:none;">
      ${csrfField}
    </form>
    <button type="button" class="btn btn-ghost-danger delete-trigger">Delete ${label}</button>
    <val-dialog id="delete-dialog">
      <h3 style="margin-bottom: 0.5rem;">Delete ${label}?</h3>
      <p style="color: var(--val-color-text-muted); font-size: var(--val-text-sm); margin-bottom: 1.5rem;">This action cannot be undone.</p>
      <div style="display: flex; gap: 0.75rem; justify-content: flex-end;">
        <button type="button" class="btn" id="delete-cancel" style="background: var(--val-color-bg-muted);">Cancel</button>
        <button type="button" class="btn btn-danger" id="delete-confirm">Delete</button>
      </div>
    </val-dialog>
    ${renderDeleteScript(nonce)}
  </div>`
}

export interface EditViewLocaleConfig {
  readonly currentLocale: string
  readonly defaultLocale: string
  readonly locales: readonly { readonly code: string; readonly label: string }[]
}

const safeJsonParseBase = fromThrowable(JSON.parse, () => null)

function safeParseJson (str: string): Record<string, string> | null {
  const result = safeJsonParseBase(str)
  if (result.isErr() || result.value === null) return null
  return result.value as Record<string, string>
}

function resolveFieldValue (raw: string | number | boolean | Date | null | undefined, localized: boolean | undefined, localeConfig: EditViewLocaleConfig | undefined): string {
  if (localized && localeConfig && raw !== null && raw !== undefined) {
    const parsed = typeof raw === 'string' ? safeParseJson(raw) : raw
    if (parsed !== null && typeof parsed === 'object' && !(parsed instanceof Date)) {
      // toFormValue, not String: a group or array value is an object, which String() made "[object Object]"
      return toFormValue((parsed as { readonly [key: string]: unknown })[localeConfig.currentLocale])
    }
    return String(raw ?? '')
  }
  return raw instanceof Date ? toFormValue(raw) : String(raw ?? '')
}

/** Renders the inner HTML of the form-fields container for a given set of form values.
 * Used both for initial page render and for the htmx partial re-render endpoint. */
export function renderFormFieldsFragment (col: CollectionConfig, formData: Record<string, string> | null, relationContext?: RelationContext, initial?: Record<string, string>): string {
  const hasConditions = col.fields.some(f => f.condition !== undefined)
  // A new form (formData null) shows every field and starts each on its default
  const values = formData ?? initial
  return col.fields.filter(f =>
    formData === null || f.condition === undefined || f.condition(formData)
  ).map(f => {
    const value = values?.[f.name] ?? ''
    const inputHtml = renderFieldInput(f, value, relationContext, undefined, values)
    return hasConditions ? `<div class="condition-trigger">${inputHtml}</div>` : inputHtml
  }).join('\n')
}

function renderLocaleTabs (col: CollectionConfig, doc: DocRow | null, localeConfig: EditViewLocaleConfig): string {
  const slug = escapeHtml(col.slug)
  return `<nav class="locale-tabs">${localeConfig.locales.map(l => {
    const active = l.code === localeConfig.currentLocale ? ' locale-tab-active' : ''
    const idSuffix = doc ? `/${escapeHtml(String(doc.id ?? ''))}/edit` : '/new'
    return `<a href="/admin/${slug}${idSuffix}?locale=${escapeHtml(l.code)}" class="locale-tab${active}">${escapeHtml(l.label)}</a>`
  }).join('')}</nav>`
}

function buildHtmxFormAttrs (hasConditionalFields: boolean, slug: string, id: string, isNew: boolean): string {
  if (!hasConditionalFields) return ''
  const partialPath = isNew ? `/admin/${slug}/new/form-fields` : `/admin/${slug}/${id}/form-fields`
  return ` hx-post="${partialPath}" hx-trigger="change from:.condition-trigger" hx-target=".form-fields" hx-swap="innerHTML" hx-include="[name]"`
}

// --- VAL-137: Live preview support ---

function resolvePreviewUrl (preview: ((doc: Record<string, string>) => string) | string, formData: Record<string, string> | null): string {
  if (formData === null) return ''
  if (typeof preview === 'function') return preview(formData)
  return preview.replace(/\[(\w+)\]/g, (_, key: string) => escapeHtml(formData[key] ?? ''))
}

function renderPreviewPane (previewUrl: string): string {
  return `<div class="preview-right">
    <val-preview-pane src="${escapeHtml(previewUrl)}" form-selector=".admin-form"></val-preview-pane>
  </div>`
}

// --- VAL-139: Ghost editor layout support ---

interface GhostLayoutFields {
  readonly titleField: FieldConfig | null
  readonly richtextField: FieldConfig
  readonly sidebarFields: readonly FieldConfig[]
}

function detectGhostLayout (col: CollectionConfig): GhostLayoutFields | null {
  const richtextField = col.fields.find(f => f.type === 'richtext')
  if (!richtextField) return null
  const titleField = col.fields.find(f => f.type === 'text') ?? null
  const mainFieldNames = new Set([titleField?.name, richtextField.name].filter(Boolean))
  const sidebarFields = col.fields.filter(f => !mainFieldNames.has(f.name))
  return { titleField, richtextField, sidebarFields }
}

function renderTitleInput (f: FieldConfig, value: string): string {
  const req = f.required ? ' required' : ''
  const placeholder = escapeHtml(f.label ?? f.name)
  return `<input class="form-input content-title" type="text" name="${escapeHtml(f.name)}" value="${escapeHtml(value)}" placeholder="${placeholder}"${req}>`
}

function renderGhostLayout (
  fields: GhostLayoutFields,
  formData: Record<string, string> | null,
  relationContext: RelationContext | undefined
): string {
  const titleValue = formData && fields.titleField ? (formData[fields.titleField.name] ?? '') : ''
  const titleHtml = fields.titleField ? renderTitleInput(fields.titleField, titleValue) : ''

  const richtextValue = formData?.[fields.richtextField.name] ?? ''
  const richtextHtml = renderFieldInput(fields.richtextField, richtextValue, relationContext, undefined, formData ?? undefined)

  const sidebarHtml = fields.sidebarFields.map(f => {
    const value = formData?.[f.name] ?? ''
    return renderFieldInput(f, value, relationContext, undefined, formData ?? undefined)
  }).join('\n')

  return `<div class="ghost-layout">
  <div class="ghost-main">
    ${titleHtml}
    ${richtextHtml}
  </div>
  <div class="ghost-sidebar">
    ${sidebarHtml}
  </div>
</div>`
}

interface ScheduleParts {
  readonly statusBadge: string
  readonly publishAtInput: string
}

function renderScheduleParts (isVersioned: boolean, doc: DocRow | null, status: string | null): ScheduleParts {
  const publishAtValue = isVersioned && doc ? toPublishAtInputValue(doc.publish_at) : ''
  return {
    statusBadge: renderStatusBadge(status, publishAtValue),
    // A published document has nothing to schedule; unpublish it first.
    publishAtInput: isVersioned && status !== 'published' ? renderPublishAtInput(publishAtValue) : ''
  }
}

// --- Shared build helpers ---

interface EditViewParts {
  readonly formSection: string
  readonly formData: Record<string, string> | null
}

interface LocaleParts {
  readonly localeTabs: string
  /** `?locale=xx` for the form and autosave: saves go to the locale on screen, not the default. */
  readonly localeQuery: string
}

function buildLocaleParts (col: CollectionConfig, doc: DocRow | null, localeConfig: EditViewLocaleConfig | undefined): LocaleParts {
  if (localeConfig === undefined || !hasLocalizedFields(col.fields)) return { localeTabs: '', localeQuery: '' }
  return {
    localeTabs: renderLocaleTabs(col, doc, localeConfig),
    localeQuery: `?locale=${escapeHtml(encodeURIComponent(localeConfig.currentLocale))}`
  }
}

function renderFieldContainer (col: CollectionConfig, formData: Record<string, string> | null, relationContext: RelationContext | undefined, hasConditionalFields: boolean): string {
  // A new form starts on the field defaults; the ghost layout applies no conditions, so they can stand in for its data
  const initial = formData === null ? defaultFormValues(col.fields) : undefined
  const ghostLayout = detectGhostLayout(col)
  if (ghostLayout) return renderGhostLayout(ghostLayout, formData ?? initial ?? null, relationContext)
  const fieldInputs = renderFormFieldsFragment(col, formData, relationContext, initial)
  return hasConditionalFields
    ? `<div class="form-fields">\n    ${fieldInputs}\n    </div>`
    : fieldInputs
}

function buildEditViewParts (col: CollectionConfig, doc: DocRow | null, csrfToken: string, relationContext: RelationContext | undefined, nonce: string | undefined, localeConfig: EditViewLocaleConfig | undefined): EditViewParts {
  const isNew = doc === null
  const slug = escapeHtml(col.slug)
  const id = !isNew ? escapeHtml(String(doc.id ?? '')) : ''
  const hasConditionalFields = col.fields.some(f => f.condition !== undefined)
  const { localeTabs, localeQuery } = buildLocaleParts(col, doc, localeConfig)
  const action = isNew ? `/admin/${slug}/new${localeQuery}` : `/admin/${slug}/${id}/edit${localeQuery}`
  // Layout fields (row, tabs, collapsible) have no column; their children do.
  // A localized value is resolved to the locale on screen here, once, so the children of a
  // layout get it too: the layout renderers read their children straight from formData.
  const formData: Record<string, string> | null = doc
    ? Object.fromEntries(flattenFields(col.fields).map(f => [f.name, resolveFieldValue(toFormValue(doc[f.name]), f.localized, localeConfig)]))
    : null

  const fieldContainer = renderFieldContainer(col, formData, relationContext, hasConditionalFields)

  const csrfField = csrfToken ? `<input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">` : ''
  const isVersioned = col.versions?.drafts === true
  const status = isVersioned && doc ? (doc._status as string ?? 'draft') : null
  const historyLink = !isNew && doc ? `<a href="/admin/${slug}/${id}/history" class="action-link">View history</a>` : ''
  const deleteSection = !isNew && doc ? renderDangerZone(col, doc, csrfField, nonce, isVersioned, status) : ''
  const htmxAttrs = buildHtmxFormAttrs(hasConditionalFields, slug, id, isNew)
  const { statusBadge, publishAtInput } = renderScheduleParts(isVersioned, doc, status)
  const actionButtons = renderActionButtons(isVersioned, isNew)
  // A draft and its published document share one row, so autosaving a
  // published document would publish every keystroke. Save or Publish only.
  const autosaveIndicator = isVersioned && status !== 'published'
    ? `<val-autosave endpoint="/admin/${slug}/${id}/autosave${localeQuery}" csrf-token="${escapeHtml(csrfToken)}"></val-autosave>`
    : ''
  const historySection = historyLink ? `<div class="edit-meta">${historyLink}</div>` : ''
  const formSection = `${statusBadge}
    ${localeTabs}<form action="${action}" method="POST" class="admin-form"${htmxAttrs}>
      ${csrfField}
      ${autosaveIndicator}
      ${fieldContainer}
      ${publishAtInput}
      ${actionButtons}
    </form>${historySection}${deleteSection}`
  return { formSection, formData }
}

export function renderEditView (col: CollectionConfig, doc: DocRow | null, csrfToken: string = '', relationContext?: RelationContext, nonce?: string, localeConfig?: EditViewLocaleConfig): string {
  const { formSection, formData } = buildEditViewParts(col, doc, csrfToken, relationContext, nonce, localeConfig)
  const preview = col.admin?.preview
  if (preview !== undefined) {
    const previewUrl = resolvePreviewUrl(preview, formData)
    return `
<div class="edit-container edit-split-pane">
  <div class="preview-left">
    ${formSection}
  </div>
  ${renderPreviewPane(previewUrl)}
</div>`
  }
  return `
<div class="edit-container">
  ${formSection}
</div>`
}
