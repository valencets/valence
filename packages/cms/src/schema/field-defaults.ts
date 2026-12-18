import type { FieldConfig } from './field-types.js'
import { flattenFields } from './field-utils.js'

type DefaultValue = string | number | boolean

/** The default a create fills in for `f`, if any. */
export function fieldDefault (f: FieldConfig): DefaultValue | undefined {
  // A default for a password would put one known secret on every new document
  if (f.type === 'password') return undefined
  const value = f.defaultValue
  return value === null ? undefined : value
}

/**
 * Fills each field the create leaves out (absent or undefined) with its `defaultValue`.
 * A value the caller gives, null and '' included, is kept: null or '' on an optional field
 * means "no value", and on a required field it is refused by validation as before.
 * Fields inside row, tabs and collapsible are filled; group, array and block children are not.
 */
export function applyFieldDefaults<T extends { readonly [key: string]: unknown }> (
  fields: readonly FieldConfig[],
  data: T
): T {
  const out: { [key: string]: unknown } = { ...data }
  for (const f of flattenFields(fields)) {
    const value = fieldDefault(f)
    if (value !== undefined && out[f.name] === undefined) out[f.name] = value
  }
  return out as T
}

/** The defaults as the strings the admin form inputs carry, for a new document. */
export function defaultFormValues (fields: readonly FieldConfig[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const f of flattenFields(fields)) {
    const value = fieldDefault(f)
    if (value !== undefined) out[f.name] = String(value)
  }
  return out
}
