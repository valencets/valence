import type { FieldConfig } from '../schema/field-types.js'
import { sanitizeOptionValue, isValidIdentifier } from './sql-sanitize.js'

const TYPE_MAP: Record<string, string> = {
  text: 'TEXT',
  textarea: 'TEXT',
  richtext: 'TEXT',
  number: 'INTEGER',
  boolean: 'BOOLEAN',
  select: 'TEXT',
  date: 'TIMESTAMPTZ',
  slug: 'TEXT',
  media: 'UUID',
  relation: 'UUID',
  group: 'JSONB',
  email: 'TEXT',
  url: 'TEXT',
  password: 'TEXT',
  json: 'JSONB',
  color: 'TEXT',
  multiselect: 'JSONB',
  array: 'JSONB',
  blocks: 'JSONB'
}

export function getColumnType (field: FieldConfig): string {
  if (field.type === 'number' && 'hasDecimals' in field && field.hasDecimals) {
    return 'NUMERIC'
  }
  return TYPE_MAP[field.type] ?? 'TEXT'
}

// A localized select's column is JSONB ({ "en": "draft", "es": null }), where a text
// IN (...) check can neither be created nor survive ALTER ... TYPE JSONB. This check
// holds every locale's value to the options (or null). The options travel as a JSON
// vars object, so jsonpath never sees them as source text. CASE keeps the strict
// path away from non-objects, which it would raise an error on.
function localizedSelectCheck (name: string, values: readonly string[]): string {
  const vars = sanitizeOptionValue(JSON.stringify({ o: values }))
  const path = 'strict $.* ? (@.type() != "null" && (@.type() != "string" || !(@ == $o[*])))'
  return `CHECK (CASE WHEN "${name}" IS NULL THEN TRUE WHEN jsonb_typeof("${name}") = 'object' THEN NOT jsonb_path_exists("${name}", '${path}', '${vars}') ELSE FALSE END)`
}

/** The option check of a select field, or '' for other fields. With `jsonb`
 *  (a localized select's column) it checks each locale's value. */
export function getSelectCheck (field: FieldConfig, jsonb = false): string {
  if (field.type !== 'select' || !('options' in field) || !isValidIdentifier(field.name)) return ''
  if (jsonb) return localizedSelectCheck(field.name, field.options.map(o => o.value))
  const values = field.options.map(o => `'${sanitizeOptionValue(o.value)}'`).join(', ')
  return `CHECK ("${field.name}" IN (${values}))`
}

/** NOT NULL, UNIQUE and the select option check for a column. Pass `jsonb`
 *  when the column is JSONB because the field is localized. */
export function getColumnConstraints (field: FieldConfig, jsonb = false): string {
  const parts: string[] = []

  if (field.required) {
    parts.push('NOT NULL')
  }

  if (field.unique) {
    parts.push('UNIQUE')
  }

  const check = getSelectCheck(field, jsonb)
  if (check) parts.push(check)

  return parts.join(' ')
}
