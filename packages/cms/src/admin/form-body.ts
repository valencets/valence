import { fromThrowable } from '@valencets/resultkit'
import type { FieldConfig } from '../schema/field-types.js'
import { flattenFields } from '../schema/field-utils.js'
import { fromDateInputValue, toDateInputValue } from './format-date.js'

/** A value decoded from an admin form post: a string, or JSON for structured fields. */
export type AdminFormValue =
  | string
  | number
  | boolean
  | null
  | readonly AdminFormValue[]
  | { readonly [key: string]: AdminFormValue }

export interface AdminFormData {
  readonly [key: string]: AdminFormValue
}

type FieldDecoder = (field: FieldConfig, params: URLSearchParams, key: string) => AdminFormValue | undefined

const safeJsonParse = fromThrowable((text: string): AdminFormValue => JSON.parse(text), () => null)

function lastValue (params: URLSearchParams, key: string): string | undefined {
  const all = params.getAll(key)
  return all[all.length - 1]
}

function decodeScalar (_field: FieldConfig, params: URLSearchParams, key: string): AdminFormValue | undefined {
  return lastValue(params, key)
}

// The form always sends one empty marker before the <select multiple>, so "nothing
// selected" arrives as [''] and can clear the field, while an absent key leaves it alone.
function decodeMultiselect (_field: FieldConfig, params: URLSearchParams, key: string): AdminFormValue | undefined {
  if (!params.has(key)) return undefined
  return params.getAll(key).filter(v => v !== '')
}

// Unparseable text passes through unchanged so Zod reports it instead of it being dropped.
function decodeJson (raw: string): AdminFormValue {
  const parsed = safeJsonParse(raw)
  return parsed.isOk() ? parsed.value : raw
}

function decodeJsonList (_field: FieldConfig, params: URLSearchParams, key: string): AdminFormValue | undefined {
  const raw = lastValue(params, key)
  if (raw === undefined) return undefined
  return raw === '' ? [] : decodeJson(raw)
}

function decodeGroup (field: FieldConfig, params: URLSearchParams, key: string): AdminFormValue | undefined {
  if (field.type !== 'group') return decodeScalar(field, params, key)
  const childPrefix = `${key}[`
  const hasChildren = [...params.keys()].some(k => k.startsWith(childPrefix))
  if (hasChildren) return decodeFields(field.fields, params, key)
  const raw = lastValue(params, key)
  return raw === undefined || raw === '' ? undefined : decodeJson(raw)
}

// A stored time of day comes back from a datetime-local input, read as UTC
function decodeDate (_field: FieldConfig, params: URLSearchParams, key: string): AdminFormValue | undefined {
  const raw = lastValue(params, key)
  return raw === undefined ? undefined : fromDateInputValue(raw)
}

const DECODERS: Readonly<Record<string, FieldDecoder>> = Object.freeze({
  date: decodeDate,
  multiselect: decodeMultiselect,
  array: decodeJsonList,
  blocks: decodeJsonList,
  group: decodeGroup
})

function decodeFields (fields: readonly FieldConfig[], params: URLSearchParams, prefix: string): AdminFormData {
  const data: Record<string, AdminFormValue> = {}
  for (const f of flattenFields(fields)) {
    const key = prefix === '' ? f.name : `${prefix}[${f.name}]`
    const decode = DECODERS[f.type] ?? decodeScalar
    const value = decode(f, params, key)
    if (value !== undefined) data[f.name] = value
  }
  return data
}

/**
 * Turns an admin form post into field values for validation.
 * Keys the form adds itself (`_csrf`, `_action`, focal point inputs) keep their last value,
 * as they always have. Multiselects read every value, array and blocks parse the JSON their
 * hidden input carries, and groups are rebuilt from `group[child]` inputs.
 */
export function decodeAdminForm (fields: readonly FieldConfig[], params: URLSearchParams): AdminFormData {
  const data: Record<string, AdminFormValue> = {}
  for (const key of params.keys()) {
    if (key.includes('[')) continue
    const value = lastValue(params, key)
    if (value !== undefined) data[key] = value
  }
  return { ...data, ...decodeFields(fields, params, '') }
}

/**
 * The string the admin form renders for a stored or decoded value: JSON for arrays and
 * objects, YYYY-MM-DD for dates (with THH:MM in UTC when they have a time), '' for null.
 */
export function toFormValue (raw: unknown): string {
  if (raw === null || raw === undefined) return ''
  if (raw instanceof Date) return toDateInputValue(raw)
  if (typeof raw === 'object') return JSON.stringify(raw)
  return String(raw)
}

/** Decoded form data as the strings the form renders, for re-rendering and field conditions. */
export function toFormSnapshot (data: { readonly [key: string]: unknown }): Record<string, string> {
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [key, toFormValue(value)]))
}
