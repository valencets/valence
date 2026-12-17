import { err, ok } from '@valencets/resultkit'
import type { Result } from '@valencets/resultkit'
import { z } from 'zod'
import type { ZodError, ZodObject, ZodTypeAny } from 'zod'
import type { FieldConfig } from '../schema/field-types.js'
import type { DocumentData } from '../db/query-builder.js'
import type { CmsError } from '../schema/types.js'
import { CmsErrorCode } from '../schema/types.js'
import { generateDraftSchema, generatePartialSchema, generateZodSchema } from './zod-generator.js'

/** `create` checks every field; `draft` and `update` check only the fields sent. */
export type ValidationMode = 'create' | 'draft' | 'update'

/** The message REST answers 400 with and the Local API puts in its INVALID_INPUT error. */
export function validationMessage (error: ZodError): string {
  const issues = error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')
  return `Validation failed: ${issues}`
}

const SCHEMA_BY_MODE: { readonly [M in ValidationMode]: (fields: readonly FieldConfig[]) => ZodObject } = {
  create: generateZodSchema,
  draft: generateDraftSchema,
  update: generatePartialSchema
}

// A value that already names its locales ({ en: 'Hello', es: 'Hola' }) is checked locale by locale
function withLocaleValues (schema: ZodObject, names: readonly string[]): ZodObject {
  if (names.length === 0) return schema
  const shape: { [name: string]: ZodTypeAny } = {}
  for (const name of names) {
    const one = schema.shape[name]
    if (one !== undefined) shape[name] = z.record(z.string(), one)
  }
  return schema.extend(shape)
}

/**
 * Checks `data` against the collection's fields with the schemas REST uses and returns it with
 * the checked values as the schemas leave them (blank optional values as null, a zone-less time
 * as UTC). Keys that are not fields (`_status`, `publish_at`, upload columns) pass through as
 * they are; the write refuses names it does not know. `localeValueNames`: localized fields whose
 * value names its locales.
 */
export function validateDocument (
  fields: readonly FieldConfig[],
  data: DocumentData,
  mode: ValidationMode,
  localeValueNames: readonly string[] = []
): Result<DocumentData, CmsError> {
  const schema = withLocaleValues(SCHEMA_BY_MODE[mode](fields), localeValueNames)
  const parsed = schema.safeParse(data)
  if (!parsed.success) {
    return err({ code: CmsErrorCode.INVALID_INPUT, message: validationMessage(parsed.error) })
  }
  const checked = parsed.data as DocumentData
  const result: { [key: string]: DocumentData[string] } = { ...data }
  for (const key of Object.keys(data)) {
    if (key in schema.shape) result[key] = checked[key] as DocumentData[string]
  }
  return ok(result)
}
