import { fromThrowable } from '@valencets/resultkit'
import { z } from 'zod'
import type { ZodObject, ZodTypeAny } from 'zod'
import type { FieldConfig } from '../schema/field-types.js'
import { flattenFields } from '../schema/field-utils.js'

const FIELD_SCHEMA_MAP: Record<string, (field: FieldConfig) => ZodTypeAny> = {
  text: buildTextSchema,
  textarea: buildTextSchema,
  richtext: buildRichtextSchema,
  number: buildNumberSchema,
  boolean: buildBooleanSchema,
  select: buildSelectSchema,
  date: buildDateSchema,
  slug: buildSlugSchema,
  media: buildUuidSchema,
  relation: buildUuidSchema,
  group: buildGroupSchema,
  email: buildEmailSchema,
  url: buildUrlSchema,
  password: buildPasswordSchema,
  json: buildJsonSchema,
  color: buildColorSchema,
  multiselect: buildMultiselectSchema,
  array: buildArraySchema,
  blocks: buildBlocksSchema
}

const REQUIRED_MESSAGE = 'Required'

function isBlankString (val: unknown): boolean {
  return typeof val === 'string' && val.trim() === ''
}

// A form posts '' for an empty input. On an optional field that means "no value",
// which is null, so an update clears the column instead of leaving it as it was.
function blankToNull (val: unknown): unknown {
  return isBlankString(val) ? null : val
}

function buildTextSchema (field: FieldConfig): ZodTypeAny {
  let schema = z.string()
  if ('minLength' in field && field.minLength !== undefined) {
    schema = schema.min(field.minLength)
  }
  if ('maxLength' in field && field.maxLength !== undefined) {
    schema = schema.max(field.maxLength)
  }
  if (field.required) {
    return schema.refine((val) => !isBlankString(val), { message: REQUIRED_MESSAGE })
  }
  return schema
}

// Elements that are content without any text, such as an image or a rule
const RICHTEXT_EMBED = /<(img|video|audio|iframe|embed|object|hr)\b/i

// The admin editor posts its empty document (<p></p>, <p><br></p>) when cleared, never ''
function isBlankRichtext (val: string): boolean {
  if (RICHTEXT_EMBED.test(val)) return false
  // Only asks whether any text is left; the stored value is the input, unchanged
  const text = val.split(/<[^>]*>/).join('').split(/&nbsp;|&#160;|&#xa0;/i).join(' ')
  return text.trim() === ''
}

function buildRichtextSchema (field: FieldConfig): ZodTypeAny {
  const schema = buildTextSchema(field)
  if (!field.required) return schema
  return schema.refine((val) => typeof val !== 'string' || !isBlankRichtext(val), { message: REQUIRED_MESSAGE })
}

// Postgres INTEGER bounds
const INTEGER_MIN = -2147483648
const INTEGER_MAX = 2147483647

// Not z.coerce.number(): it turns '' and null into 0, so clearing a number saved 0.
function toNumberInput (val: unknown): unknown {
  if (typeof val !== 'string') return val
  return isBlankString(val) ? null : Number(val)
}

function buildNumberSchema (field: FieldConfig): ZodTypeAny {
  let schema = z.number({
    error: (issue) => issue.input === null || issue.input === undefined ? REQUIRED_MESSAGE : undefined
  })
  // Without hasDecimals the column is INTEGER: refuse a fraction here rather than in Postgres,
  // or, for a localized field stored as JSONB, never
  if (!('hasDecimals' in field && field.hasDecimals === true)) {
    schema = schema.int().min(INTEGER_MIN).max(INTEGER_MAX)
  }
  if ('min' in field && field.min !== undefined) {
    schema = schema.min(field.min)
  }
  if ('max' in field && field.max !== undefined) {
    schema = schema.max(field.max)
  }
  return z.preprocess(toNumberInput, field.required ? schema : schema.nullable())
}

function buildBooleanSchema (_field: FieldConfig): ZodTypeAny {
  return z.preprocess(
    (val) => val === 'true' ? true : val === 'false' ? false : val,
    z.boolean()
  )
}

function buildSelectSchema (field: FieldConfig): ZodTypeAny {
  if ('options' in field && field.options.length > 0) {
    const values = field.options.map(o => o.value)
    const first = values[0]
    const rest = values.slice(1)
    if (first !== undefined) {
      return z.enum([first, ...rest])
    }
  }
  return z.string()
}

// An ISO 8601 date, optionally with a time and zone. Parts are captured so the date can be checked
// against the calendar: V8's Date rolls 2024-02-30 over to March 1 and cannot read a "+05" zone,
// which Postgres reads.
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2})(?::?(\d{2}))?)?)?$/

const DAYS_IN_MONTH = Object.freeze([31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const)

function isLeapYear (year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

function isCalendarDay (year: number, month: number, day: number): boolean {
  const days = month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month - 1]
  return year >= 1 && days !== undefined && day >= 1 && day <= days
}

// Absent parts arrive as undefined and count as 0; Postgres allows zones up to 15:59
function isClockTime (parts: ReadonlyArray<string | undefined>): boolean {
  const [hour, minute, second, zoneHour, zoneMinute] = parts.map(p => Number(p ?? 0))
  return (hour ?? 0) <= 23 && (minute ?? 0) <= 59 && (second ?? 0) <= 59 && (zoneHour ?? 0) <= 15 && (zoneMinute ?? 0) <= 59
}

function isIsoDate (val: string): boolean {
  const match = ISO_DATE.exec(val)
  if (match === null) return false
  const [, year, month, day, ...time] = match
  return isCalendarDay(Number(year), Number(month), Number(day)) && isClockTime(time)
}

// A date and time with no zone, T or space between them
const ZONELESS_DATE_TIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/

function buildDateSchema (_field: FieldConfig): ZodTypeAny {
  // postgres.js sends a date through new Date(), which cannot read an hour-only zone: spell it +05:00.
  // It would read a time with no zone in the server's zone: the admin and publish_at mean UTC, so say Z.
  return z.string()
    .refine((val) => !isBlankString(val), { message: REQUIRED_MESSAGE, abort: true })
    .refine(isIsoDate, { message: 'Must be an ISO 8601 date' })
    .transform(val => val.replace(/(:\d{2}(?:\.\d+)?[+-]\d{2})$/, '$1:00').replace(ZONELESS_DATE_TIME, '$1T$2Z'))
}

function buildSlugSchema (_field: FieldConfig): ZodTypeAny {
  return z.string()
}

function buildUuidSchema (_field: FieldConfig): ZodTypeAny {
  return z.string().uuid()
}

function buildGroupSchema (field: FieldConfig): ZodTypeAny {
  if ('fields' in field) {
    return buildObjectSchema(field.fields)
  }
  return z.object({})
}

function buildEmailSchema (_field: FieldConfig): ZodTypeAny {
  return z.string().email()
}

function buildUrlSchema (_field: FieldConfig): ZodTypeAny {
  return z.string().url()
}

function buildPasswordSchema (field: FieldConfig): ZodTypeAny {
  let schema = z.string()
  if ('minLength' in field && field.minLength !== undefined) {
    schema = schema.min(field.minLength)
  }
  if ('maxLength' in field && field.maxLength !== undefined) {
    schema = schema.max(field.maxLength)
  }
  return schema
}

const safeJsonParseForZod = fromThrowable(JSON.parse, () => null)

function buildJsonSchema (_field: FieldConfig): ZodTypeAny {
  return z.string().refine(
    (val) => safeJsonParseForZod(val).isOk(),
    { message: 'Invalid JSON' }
  )
}

function buildColorSchema (_field: FieldConfig): ZodTypeAny {
  return z.string().regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/, 'Invalid hex color')
}

function buildMultiselectSchema (field: FieldConfig): ZodTypeAny {
  if ('options' in field && field.options.length > 0) {
    const values = field.options.map(o => o.value)
    const first = values[0]
    const rest = values.slice(1)
    if (first !== undefined) {
      return z.array(z.enum([first, ...rest]))
    }
  }
  return z.array(z.string())
}

function buildArraySchema (field: FieldConfig): ZodTypeAny {
  if ('fields' in field) {
    return z.array(buildObjectSchema(field.fields))
  }
  return z.array(z.object({}))
}

function buildBlocksSchema (field: FieldConfig): ZodTypeAny {
  if (!('blocks' in field)) return z.array(z.object({}))
  const blockSchemas = field.blocks.map(block => {
    const shape = buildObjectSchema(block.fields).shape
    return z.object({ blockType: z.literal(block.slug), ...shape })
  })
  let itemSchema: ZodTypeAny
  const first = blockSchemas[0]
  if (first !== undefined && blockSchemas.length >= 2) {
    const rest = blockSchemas.slice(1)
    // Zod discriminatedUnion requires [schema, ...schema[]] tuple
    itemSchema = z.discriminatedUnion('blockType', [first, ...rest] as [typeof first, ...(typeof first)[]])
  } else if (first !== undefined) {
    itemSchema = first
  } else {
    return z.array(z.object({}))
  }
  let schema = z.array(itemSchema)
  if ('minRows' in field && field.minRows !== undefined) {
    schema = schema.min(field.minRows)
  }
  if ('maxRows' in field && field.maxRows !== undefined) {
    schema = schema.max(field.maxRows)
  }
  return schema
}

// Optional fields with no meaningful empty string: '', spaces and null all store null.
const CLEARS_TO_NULL: ReadonlySet<string> = new Set(['date', 'select', 'relation', 'media', 'email', 'url', 'color', 'json'])

function buildObjectSchema (fields: readonly FieldConfig[], wrapLocalized?: boolean): ZodObject {
  const shape: Record<string, ZodTypeAny> = {}

  for (const f of flattenFields(fields)) {
    const builder = FIELD_SCHEMA_MAP[f.type]
    if (builder === undefined) continue
    let fieldSchema = builder(f)
    if (wrapLocalized && f.localized) {
      fieldSchema = z.record(z.string(), fieldSchema)
    }
    if (!f.required) {
      if (CLEARS_TO_NULL.has(f.type)) {
        fieldSchema = z.preprocess(blankToNull, fieldSchema.nullable().optional())
      } else if (f.type === 'password') {
        // An empty password input means "keep the current one".
        fieldSchema = z.preprocess(
          (val) => (typeof val === 'string' && val === '') ? undefined : val,
          fieldSchema.optional()
        )
      } else if (f.type === 'boolean') {
        // null is "no value", as on the fields above; '' is left to the form decoder
        fieldSchema = fieldSchema.nullable().optional()
      } else {
        fieldSchema = fieldSchema.optional()
      }
    }
    shape[f.name] = fieldSchema
  }

  return z.object(shape)
}

export function generateZodSchema (fields: readonly FieldConfig[]): ZodObject {
  return buildObjectSchema(fields)
}

export function generatePartialSchema (fields: readonly FieldConfig[]): ZodObject {
  return buildObjectSchema(fields).partial()
}

/** Draft schema for incomplete saves. Currently identical to partial schema
 *  but will diverge when draft-specific system field requirements are added. */
export function generateDraftSchema (fields: readonly FieldConfig[]): ZodObject {
  return buildObjectSchema(fields).partial()
}

export function generateLocalizedSchema (fields: readonly FieldConfig[]): ZodObject {
  return buildObjectSchema(fields, true)
}

export function generateConditionalSchema (
  fields: readonly FieldConfig[],
  formData: Record<string, string>
): ZodObject {
  const visibleFields = fields.filter(
    (f) => f.condition === undefined || f.condition(formData)
  )
  return buildObjectSchema(visibleFields)
}

export function generateConditionalPartialSchema (
  fields: readonly FieldConfig[],
  formData: Record<string, string>
): ZodObject {
  const visibleFields = fields.filter(
    (f) => f.condition === undefined || f.condition(formData)
  )
  return buildObjectSchema(visibleFields).partial()
}
