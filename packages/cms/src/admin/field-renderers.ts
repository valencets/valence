import { fromThrowable } from '@valencets/resultkit'
import type { FieldConfig } from '../schema/field-types.js'
import { escapeHtml } from './escape.js'
import { toFormValue } from './form-body.js'
import { toDateInputValue } from './format-date.js'
import { flattenFields } from '../schema/field-utils.js'

export interface RelationOption {
  readonly id: string
  readonly label: string
}

export interface RelationContext {
  readonly [fieldName: string]: readonly RelationOption[]
}

export interface SizeVariant {
  readonly filename: string
  readonly width: number
  readonly height: number
}

export interface UploadContext {
  readonly focalPoint?: boolean | undefined
  readonly focalX?: number | undefined
  readonly focalY?: number | undefined
  readonly sizes?: Record<string, SizeVariant> | undefined
  readonly storedPath?: string | undefined
}

const RENDERER_MAP: Record<string, (f: FieldConfig, value: string) => string> = {
  text: renderTextInput,
  slug: renderTextInput,
  textarea: renderTextarea,
  richtext: renderRichtextEditor,
  number: renderNumberInput,
  boolean: renderCheckbox,
  select: renderSelect,
  date: renderDateInput,
  media: renderMediaUpload,
  relation: renderRelation,
  group: renderGroup,
  email: renderEmailInput,
  url: renderUrlInput,
  password: renderPasswordInput,
  json: renderJsonTextarea,
  color: renderColorInput,
  multiselect: renderMultiselect,
  array: renderArrayField,
  blocks: renderBlocksField,
  tabs: renderTabs,
  row: renderRow,
  collapsible: renderCollapsible
}

function renderTextInput (f: FieldConfig, value: string): string {
  const req = f.required ? ' required' : ''
  return `<label class="form-field"><span>${escapeHtml(f.label ?? f.name)}</span><input class="form-input" type="text" name="${escapeHtml(f.name)}" value="${escapeHtml(value)}"${req}></label>`
}

function renderTextarea (f: FieldConfig, value: string): string {
  const req = f.required ? ' required' : ''
  return `<label class="form-field"><span>${escapeHtml(f.label ?? f.name)}</span><textarea class="form-textarea" name="${escapeHtml(f.name)}"${req}>${escapeHtml(value)}</textarea></label>`
}

function renderNumberInput (f: FieldConfig, value: string): string {
  const req = f.required ? ' required' : ''
  let attrs = ''
  if ('min' in f && f.min !== undefined) attrs += ` min="${escapeHtml(String(f.min))}"`
  if ('max' in f && f.max !== undefined) attrs += ` max="${escapeHtml(String(f.max))}"`
  return `<label class="form-field"><span>${escapeHtml(f.label ?? f.name)}</span><input class="form-input" type="number" name="${escapeHtml(f.name)}" value="${escapeHtml(value)}"${attrs}${req}></label>`
}

function renderCheckbox (f: FieldConfig, value: string): string {
  const checked = value === 'true' ? ' checked' : ''
  return `<label class="form-checkbox"><input type="hidden" name="${escapeHtml(f.name)}" value="false"><input type="checkbox" name="${escapeHtml(f.name)}" value="true"${checked}> ${escapeHtml(f.label ?? f.name)}</label>`
}

function renderSelect (f: FieldConfig, value: string): string {
  const options = 'options' in f
    ? f.options.map(o => {
      const sel = o.value === value ? ' selected' : ''
      return `<option value="${escapeHtml(o.value)}"${sel}>${escapeHtml(o.label)}</option>`
    }).join('')
    : ''
  // Without an empty choice the browser picks the first option, so saving the form
  // would quietly store it in an optional select that had no value.
  const emptyOpt = f.required ? '' : `<option value=""${value === '' ? ' selected' : ''}>\u2014 None \u2014</option>`
  // A stored value that is no longer an option stays selected, so a save is refused with the
  // field's name rather than quietly storing None or the first option
  const known = 'options' in f && f.options.some(o => o.value === value)
  const staleOpt = value === '' || known ? '' : `<option value="${escapeHtml(value)}" selected>${escapeHtml(value)} (not an option)</option>`
  return `<label class="form-field"><span>${escapeHtml(f.label ?? f.name)}</span><select class="form-select" name="${escapeHtml(f.name)}">${emptyOpt}${staleOpt}${options}</select></label>`
}

// A date with a time of day gets a datetime-local input in UTC, as publish at does, so
// saving the form does not cut it to midnight. The step lets the input hold stored seconds
// (step="1") or milliseconds (step="0.001"); the default step of 60 would refuse them.
function dateInputStep (inputValue: string): string {
  if (inputValue.length > 19) return ' step="0.001"'
  return inputValue.length > 16 ? ' step="1"' : ''
}

function renderDateInput (f: FieldConfig, value: string): string {
  const req = f.required ? ' required' : ''
  const inputValue = toDateInputValue(value)
  const withTime = inputValue.includes('T')
  const type = withTime ? 'datetime-local' : 'date'
  const step = withTime ? dateInputStep(inputValue) : ''
  const zone = withTime ? ' (UTC)' : ''
  return `<label class="form-field"><span>${escapeHtml(f.label ?? f.name)}${zone}</span><input class="form-input" type="${type}" name="${escapeHtml(f.name)}" value="${escapeHtml(inputValue)}"${step}${req}></label>`
}

function renderRichtextEditor (f: FieldConfig, value: string): string {
  const templateTag = value
    ? `<template class="richtext-initial">${escapeHtml(value)}</template>`
    : ''
  return `<label class="form-field"><span>${escapeHtml(f.label ?? f.name)}</span><div class="richtext-wrap"><input type="hidden" name="${escapeHtml(f.name)}" value="${escapeHtml(value)}"><div class="richtext-editor" data-field="${escapeHtml(f.name)}"></div>${templateTag}</div></label>`
}

function renderRelation (f: FieldConfig, value: string, context?: RelationContext): string {
  const options = context?.[f.name]
  if (!options) return renderTextInput(f, value)
  const req = f.required ? ' required' : ''
  const emptyOpt = f.required ? '' : '<option value="">\u2014 None \u2014</option>'
  const optionTags = options.map(o => {
    const sel = o.id === value ? ' selected' : ''
    return `<option value="${escapeHtml(o.id)}"${sel}>${escapeHtml(o.label)}</option>`
  }).join('')
  return `<label class="form-field"><span>${escapeHtml(f.label ?? f.name)}</span><select class="form-select" name="${escapeHtml(f.name)}"${req}>${emptyOpt}${optionTags}</select></label>`
}

const safeJsonParseValue = fromThrowable((text: string): unknown => JSON.parse(text), () => null)

function parseGroupValue (value: string): { readonly [key: string]: unknown } {
  if (!value) return {}
  const result = safeJsonParseValue(value)
  if (result.isErr()) return {}
  const parsed = result.value
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? { ...parsed } : {}
}

// A group is one JSONB column: children read the group's own value and post as
// `group[child]`, which decodeAdminForm rebuilds. Layout children are flattened, as the
// group's schema flattens them.
function renderGroup (f: FieldConfig, value: string): string {
  const stored = parseGroupValue(value)
  const inner = f.type === 'group'
    ? flattenFields(f.fields).map(child => renderFieldInput({ ...child, name: `${f.name}[${child.name}]` }, toFormValue(stored[child.name]))).join('\n')
    : ''
  return `<fieldset><legend>${escapeHtml(f.label ?? f.name)}</legend>${inner}</fieldset>`
}

function renderFocalPointUI (f: FieldConfig, storedPath: string, focalX: number, focalY: number): string {
  return `<div class="focal-point-selector" data-field="${escapeHtml(f.name)}">` +
    `<img src="/media/${escapeHtml(storedPath)}" class="focal-point-image" alt="">` +
    `<div class="focal-point-marker" style="left: ${focalX * 100}%; top: ${focalY * 100}%"></div>` +
    `<input type="hidden" name="${escapeHtml(f.name)}_focalX" value="${escapeHtml(String(focalX))}">` +
    `<input type="hidden" name="${escapeHtml(f.name)}_focalY" value="${escapeHtml(String(focalY))}">` +
    '</div>'
}

function renderImagePreview (storedPath: string): string {
  return `<div class="media-preview"><img src="/media/${escapeHtml(storedPath)}" alt=""></div>`
}

function renderVariantThumbnails (sizes: Record<string, SizeVariant>): string {
  const thumbs = Object.entries(sizes).map(([name, meta]) =>
    '<div class="variant-thumb">' +
    `<img src="/media/${escapeHtml(meta.filename)}" alt="${escapeHtml(name)}" width="80">` +
    `<span class="variant-label">${escapeHtml(name)} (${escapeHtml(String(meta.width))}\u00d7${escapeHtml(String(meta.height))})</span>` +
    '</div>'
  ).join('')
  return `<div class="variant-thumbnails">${thumbs}</div>`
}

function renderMediaPreview (f: FieldConfig, value: string, uploadContext?: UploadContext): string {
  if (value && uploadContext?.storedPath && uploadContext.focalPoint) {
    const focalX = uploadContext.focalX ?? 0.5
    const focalY = uploadContext.focalY ?? 0.5
    return renderFocalPointUI(f, uploadContext.storedPath, focalX, focalY)
  }
  if (value && uploadContext?.storedPath) {
    return renderImagePreview(uploadContext.storedPath)
  }
  if (value) {
    return `<div class="media-preview"><span>${escapeHtml(value)}</span></div>`
  }
  return '<div class="media-preview"></div>'
}

function renderMediaUpload (f: FieldConfig, value: string, uploadContext?: UploadContext): string {
  // The file input only feeds the hidden id; once there is an id, no new file is needed.
  const req = f.required && value === '' ? ' required' : ''
  const preview = renderMediaPreview(f, value, uploadContext)
  const variantThumbs = uploadContext?.sizes
    ? renderVariantThumbnails(uploadContext.sizes)
    : ''
  const endpoint = `/media/upload?collection=${encodeURIComponent(f.type === 'media' ? f.relationTo : '')}`
  const dropZone = `<div class="media-drop-zone" data-upload-endpoint="${escapeHtml(endpoint)}" data-field="${escapeHtml(f.name)}">` +
    `<input type="hidden" name="${escapeHtml(f.name)}" value="${escapeHtml(value)}">` +
    `<input type="file" class="form-input" accept="image/*,video/*,audio/*,application/pdf"${req}>` +
    '<p class="drop-zone-text">Drop file here or click to upload</p>' +
    '</div>'
  return `<label class="form-field"><span>${escapeHtml(f.label ?? f.name)}</span>${dropZone}${preview}${variantThumbs}</label>`
}

function renderEmailInput (f: FieldConfig, value: string): string {
  const req = f.required ? ' required' : ''
  return `<label class="form-field"><span>${escapeHtml(f.label ?? f.name)}</span><input class="form-input" type="email" name="${escapeHtml(f.name)}" value="${escapeHtml(value)}"${req}></label>`
}

function renderUrlInput (f: FieldConfig, value: string): string {
  const req = f.required ? ' required' : ''
  return `<label class="form-field"><span>${escapeHtml(f.label ?? f.name)}</span><input class="form-input" type="url" name="${escapeHtml(f.name)}" value="${escapeHtml(value)}"${req}></label>`
}

function renderPasswordInput (f: FieldConfig, value: string): string {
  const req = f.required ? ' required' : ''
  return `<label class="form-field"><span>${escapeHtml(f.label ?? f.name)}</span><input class="form-input" type="password" name="${escapeHtml(f.name)}" value="${escapeHtml(value)}"${req}></label>`
}

function renderJsonTextarea (f: FieldConfig, value: string): string {
  const req = f.required ? ' required' : ''
  return `<label class="form-field"><span>${escapeHtml(f.label ?? f.name)}</span><textarea class="form-json" name="${escapeHtml(f.name)}"${req}>${escapeHtml(value)}</textarea></label>`
}

function renderColorInput (f: FieldConfig, value: string): string {
  const req = f.required ? ' required' : ''
  return `<label class="form-field"><span>${escapeHtml(f.label ?? f.name)}</span><input class="form-input" type="color" name="${escapeHtml(f.name)}" value="${escapeHtml(value)}"${req}></label>`
}

function parseMultiselectValue (value: string): readonly string[] {
  if (!value) return []
  if (!value.startsWith('[')) return value.split(',')
  const result = safeJsonParseValue(value)
  if (result.isErr() || !Array.isArray(result.value)) return []
  return result.value.map(v => String(v))
}

// The empty hidden input goes first so a post with nothing selected still names the field.
function renderMultiselect (f: FieldConfig, value: string): string {
  const selected = parseMultiselectValue(value)
  const options = 'options' in f
    ? f.options.map(o => {
      const sel = selected.includes(o.value) ? ' selected' : ''
      return `<option value="${escapeHtml(o.value)}"${sel}>${escapeHtml(o.label)}</option>`
    }).join('')
    : ''
  // As in a select: a stored value no longer among the options stays selected, so a save is
  // refused with the field's name instead of quietly dropping it
  const known = new Set('options' in f ? f.options.map(o => o.value) : [])
  const stale = selected.filter(v => known.size > 0 && !known.has(v))
    .map(v => `<option value="${escapeHtml(v)}" selected>${escapeHtml(v)} (not an option)</option>`).join('')
  return `<label class="form-field"><span>${escapeHtml(f.label ?? f.name)}</span><input type="hidden" name="${escapeHtml(f.name)}" value=""><select class="form-select" name="${escapeHtml(f.name)}" multiple>${stale}${options}</select></label>`
}

const ARRAY_INDEX_PLACEHOLDER = '__index__'

function parseArrayRows (value: string): Array<{ readonly [key: string]: unknown }> {
  if (!value) return []
  const result = safeJsonParseValue(value)
  if (result.isErr() || !Array.isArray(result.value)) return []
  return result.value.filter((row): row is { [key: string]: unknown } => row !== null && typeof row === 'object')
}

// Row inputs are named under the array field so they never post as collection fields; the
// hidden JSON input is what saves, and array-field-client rewrites it on every edit.
function renderArrayRow (f: FieldConfig, index: string, row: { readonly [key: string]: unknown }): string {
  const children = 'fields' in f ? f.fields : []
  const inputs = children.map(child =>
    renderFieldInput({ ...child, name: `${f.name}[${index}][${child.name}]` }, toFormValue(row[child.name]))
  ).join('')
  return `<fieldset class="array-row" data-array-index="${escapeHtml(index)}">${inputs}<button type="button" class="array-remove">Remove</button></fieldset>`
}

function renderArrayField (f: FieldConfig, value: string): string {
  const rows = parseArrayRows(value).map((row, i) => renderArrayRow(f, String(i), row)).join('')
  // A <template> is not part of the form, so the blank row is neither posted nor validated
  const blank = renderArrayRow(f, ARRAY_INDEX_PLACEHOLDER, {})
  return `<div class="array-field" data-field="${escapeHtml(f.name)}"><label class="form-field"><span>${escapeHtml(f.label ?? f.name)}</span></label><input type="hidden" name="${escapeHtml(f.name)}" value="${escapeHtml(value)}"><div class="array-rows" data-field="${escapeHtml(f.name)}">${rows}</div><template class="array-row-template">${blank}</template><button type="button" class="array-add" data-field="${escapeHtml(f.name)}">+ Add row</button></div>`
}

interface BlockValue {
  blockType?: string
  [key: string]: string | undefined
}

const safeJsonParseBlocks = fromThrowable(JSON.parse, () => null)

/** JSON.parse boundary for blocks field value — uses fromThrowable per project pattern. */
function parseBlocksJson (value: string): Array<BlockValue> {
  if (!value) return []
  const result = safeJsonParseBlocks(value)
  if (result.isErr() || result.value === null) return []
  return result.value as Array<BlockValue>
}

function renderBlocksField (f: FieldConfig, value: string): string {
  const blocks = parseBlocksJson(value)
  const blockDefs = 'blocks' in f ? f.blocks : []
  const blockOptions = blockDefs.map(b => {
    const label = b.labels?.singular ?? b.slug
    return '<option value="' + escapeHtml(b.slug) + '">' + escapeHtml(label) + '</option>'
  }).join('')
  const blockFieldsets = blocks.map((block, i) => {
    const def = blockDefs.find(b => b.slug === block.blockType)
    if (!def) return ''
    const legend = def.labels?.singular ?? def.slug
    // Named under the blocks field so they never post as a collection field; the hidden
    // JSON input is what saves, and blocks-client keys it by the last name segment.
    const fieldInputs = def.fields.map(child => {
      const childVal = block[child.name] ?? ''
      return renderFieldInput({ ...child, name: `${f.name}[${i}][${child.name}]` }, childVal)
    }).join('\n')
    return '<fieldset class="blocks-item" data-block-index="' + i + '" data-block-type="' + escapeHtml(block.blockType ?? '') + '"><legend>' + escapeHtml(legend) + '</legend>' + fieldInputs + '<button type="button" class="blocks-remove">Remove</button></fieldset>'
  }).join('\n')
  const configJson = escapeHtml(JSON.stringify(blockDefs.map(b => ({ slug: b.slug, fields: b.fields.map(bf => ({ type: bf.type, name: bf.name })), labels: b.labels }))))
  return '<div class="blocks-field" data-blocks-config="' + configJson + '"><label class="form-field"><span>' + escapeHtml(f.label ?? f.name) + '</span></label><input type="hidden" name="' + escapeHtml(f.name) + '" value="' + escapeHtml(value) + '">' + blockFieldsets + '<div class="blocks-add"><select class="blocks-type-select">' + blockOptions + '</select><button type="button" class="blocks-add-btn">+ Add block</button></div></div>'
}

function renderTabs (f: FieldConfig, _value: string, formData?: Record<string, string>): string {
  const tabs = 'tabs' in f ? f.tabs : []
  const navButtons = tabs.map((tab, i) => {
    const activeClass = i === 0 ? ' tab-active' : ''
    return `<button type="button" class="tab-btn${activeClass}" data-tab="${i}">${escapeHtml(tab.label)}</button>`
  }).join('')
  const panels = tabs.map((tab, i) => {
    const activeClass = i === 0 ? ' tab-active' : ''
    const hiddenStyle = i === 0 ? '' : ' style="display:none"'
    const children = tab.fields.map(child => renderFieldInput(child, formData?.[child.name] ?? '', undefined, undefined, formData)).join('\n')
    return `<div class="tab-panel${activeClass}" data-tab-panel="${i}"${hiddenStyle}>${children}</div>`
  }).join('\n')
  return `<div class="tabs-field" data-field="${escapeHtml(f.name)}"><nav class="tabs-nav">${navButtons}</nav>${panels}</div>`
}

function renderRow (f: FieldConfig, _value: string, formData?: Record<string, string>): string {
  const fields = 'fields' in f ? f.fields : []
  const cols = fields.length
  const children = fields.map(child => renderFieldInput(child, formData?.[child.name] ?? '', undefined, undefined, formData)).join('\n')
  return `<div class="row-field" style="display:grid;grid-template-columns:repeat(${cols},1fr);gap:1rem">${children}</div>`
}

function renderCollapsible (f: FieldConfig, _value: string, formData?: Record<string, string>): string {
  const fields = 'fields' in f ? f.fields : []
  const collapsed = 'collapsed' in f ? f.collapsed : undefined
  const openAttr = collapsed === true ? '' : ' open'
  const children = fields.map(child => renderFieldInput(child, formData?.[child.name] ?? '', undefined, undefined, formData)).join('\n')
  return `<details class="collapsible-field"${openAttr}><summary>${escapeHtml(f.label ?? f.name)}</summary>${children}</details>`
}

export function renderFieldInput (f: FieldConfig, value: string, context?: RelationContext, uploadContext?: UploadContext, formData?: Record<string, string>): string {
  const renderer = RENDERER_MAP[f.type]
  if (!renderer) return `<p>Unsupported field type: ${escapeHtml(f.type)}</p>`
  if (f.type === 'relation') return renderRelation(f, value, context)
  if (f.type === 'media') return renderMediaUpload(f, value, uploadContext)
  if (f.type === 'group') return renderGroup(f, value)
  if (f.type === 'tabs') return renderTabs(f, value, formData)
  if (f.type === 'row') return renderRow(f, value, formData)
  if (f.type === 'collapsible') return renderCollapsible(f, value, formData)
  return renderer(f, value)
}
