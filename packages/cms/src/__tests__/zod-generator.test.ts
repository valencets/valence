import { describe, it, expect } from 'vitest'
import { generateZodSchema, generatePartialSchema, generateDraftSchema, generateLocalizedSchema, generateConditionalSchema, generateConditionalPartialSchema } from '../validation/zod-generator.js'
import { field } from '../schema/fields.js'
import type { FieldConfig } from '../schema/field-types.js'

describe('generateZodSchema()', () => {
  it('generates a schema for a text field', () => {
    const fields: readonly FieldConfig[] = [
      field.text({ name: 'title', required: true })
    ]
    const schema = generateZodSchema(fields)
    const valid = schema.safeParse({ title: 'Hello' })
    expect(valid.success).toBe(true)

    const invalid = schema.safeParse({ title: '' })
    expect(invalid.success).toBe(false) // a required text must not be blank
  })

  it('rejects missing required fields', () => {
    const fields: readonly FieldConfig[] = [
      field.text({ name: 'title', required: true })
    ]
    const schema = generateZodSchema(fields)
    const result = schema.safeParse({})
    expect(result.success).toBe(false)
  })

  it('allows missing optional fields', () => {
    const fields: readonly FieldConfig[] = [
      field.text({ name: 'title' })
    ]
    const schema = generateZodSchema(fields)
    const result = schema.safeParse({})
    expect(result.success).toBe(true)
  })

  it('validates text minLength and maxLength', () => {
    const fields: readonly FieldConfig[] = [
      field.text({ name: 'code', required: true, minLength: 2, maxLength: 5 })
    ]
    const schema = generateZodSchema(fields)

    expect(schema.safeParse({ code: 'AB' }).success).toBe(true)
    expect(schema.safeParse({ code: 'A' }).success).toBe(false)
    expect(schema.safeParse({ code: 'ABCDEF' }).success).toBe(false)
  })

  it('validates number fields', () => {
    const fields: readonly FieldConfig[] = [
      field.number({ name: 'price', required: true, min: 0, max: 100 })
    ]
    const schema = generateZodSchema(fields)

    expect(schema.safeParse({ price: 50 }).success).toBe(true)
    expect(schema.safeParse({ price: -1 }).success).toBe(false)
    expect(schema.safeParse({ price: 101 }).success).toBe(false)
    expect(schema.safeParse({ price: 'abc' }).success).toBe(false)
  })

  it('keeps a whole-number field inside the INTEGER range, localized or not', () => {
    const plain = generateZodSchema([field.number({ name: 'rank' })])
    expect(plain.safeParse({ rank: 2147483647 }).success).toBe(true)
    expect(plain.safeParse({ rank: -2147483648 }).success).toBe(true)
    expect(plain.safeParse({ rank: 2147483648 }).success).toBe(false)
    expect(plain.safeParse({ rank: -2147483649 }).success).toBe(false)
    const localized = generateLocalizedSchema([field.number({ name: 'rank', localized: true })])
    expect(localized.safeParse({ rank: { en: 3000000000 } }).success).toBe(false)
    expect(localized.safeParse({ rank: { en: 7 } }).success).toBe(true)
    const decimals = generateZodSchema([field.number({ name: 'price', hasDecimals: true })])
    expect(decimals.safeParse({ price: 3000000000.5 }).success).toBe(true)
  })

  it('validates boolean fields', () => {
    const fields: readonly FieldConfig[] = [
      field.boolean({ name: 'active', required: true })
    ]
    const schema = generateZodSchema(fields)

    expect(schema.safeParse({ active: true }).success).toBe(true)
    expect(schema.safeParse({ active: false }).success).toBe(true)
    expect(schema.safeParse({ active: 'yes' }).success).toBe(false)
  })

  it('coerces "true"/"false" strings to booleans for form submission', () => {
    const fields: readonly FieldConfig[] = [
      field.boolean({ name: 'published', required: true })
    ]
    const schema = generateZodSchema(fields)

    const trueResult = schema.safeParse({ published: 'true' })
    expect(trueResult.success).toBe(true)
    if (trueResult.success) expect(trueResult.data.published).toBe(true)

    const falseResult = schema.safeParse({ published: 'false' })
    expect(falseResult.success).toBe(true)
    if (falseResult.success) expect(falseResult.data.published).toBe(false)
  })

  it('validates select fields against options', () => {
    const fields: readonly FieldConfig[] = [
      field.select({
        name: 'status',
        required: true,
        options: [
          { label: 'Draft', value: 'draft' },
          { label: 'Published', value: 'published' }
        ]
      })
    ]
    const schema = generateZodSchema(fields)

    expect(schema.safeParse({ status: 'draft' }).success).toBe(true)
    expect(schema.safeParse({ status: 'published' }).success).toBe(true)
    expect(schema.safeParse({ status: 'archived' }).success).toBe(false)
  })

  it('validates date fields as ISO strings or Date objects', () => {
    const fields: readonly FieldConfig[] = [
      field.date({ name: 'publishedAt', required: true })
    ]
    const schema = generateZodSchema(fields)

    expect(schema.safeParse({ publishedAt: '2026-03-18T00:00:00Z' }).success).toBe(true)
    expect(schema.safeParse({ publishedAt: 123 }).success).toBe(false)
  })

  it('refuses a date that is not on the calendar and accepts every ISO zone form Postgres reads', () => {
    const schema = generateZodSchema([field.date({ name: 'at', required: true })])
    const accepts = (at: string): boolean => schema.safeParse({ at }).success
    for (const at of ['2024-02-29', '2027-01-31', '2027-12-31T23:59:59.999Z', '2027-01-31T10:00:00+05', '2027-01-31T10:00:00+05:30', '2027-01-31T10:00:00-0800', '2027-01-31 10:00']) {
      expect(accepts(at), at).toBe(true)
    }
    for (const at of ['2024-02-30', '2023-02-29', '2027-04-31', '2027-13-01', '2027-00-10', '2027-01-00', '0000-01-01', '2027-01-31T24:00', '2027-01-31T10:60', '2027-01-31T10:00:61', '2027-01-31T10:00+16']) {
      expect(accepts(at), at).toBe(false)
    }
  })

  it('spells an hour-only zone as +05:00 so the write can read it, and leaves other dates as sent', () => {
    const schema = generateZodSchema([field.date({ name: 'at', required: true })])
    const out = (at: string): unknown => {
      const result = schema.safeParse({ at })
      return result.success ? result.data.at : undefined
    }
    expect(out('2027-01-31T10:00:00+05')).toBe('2027-01-31T10:00:00+05:00')
    expect(out('2027-01-31T10:00-03')).toBe('2027-01-31T10:00-03:00')
    expect(out('2027-01-31')).toBe('2027-01-31')
    expect(out('2027-01-31T10:00:00+05:30')).toBe('2027-01-31T10:00:00+05:30')
    expect(out('2027-01-31T10:00:00Z')).toBe('2027-01-31T10:00:00Z')
  })

  // Without a zone the write read it in the server's zone; the admin and publish_at mean UTC
  it('reads a date and time with no zone as UTC', () => {
    const schema = generateZodSchema([field.date({ name: 'at', required: true })])
    const out = (at: string): unknown => {
      const result = schema.safeParse({ at })
      return result.success ? result.data.at : undefined
    }
    expect(out('2027-01-31T10:00')).toBe('2027-01-31T10:00Z')
    expect(out('2027-01-31T10:00:30.25')).toBe('2027-01-31T10:00:30.25Z')
    expect(out('2027-01-31 10:00')).toBe('2027-01-31T10:00Z')
  })

  it('validates slug fields as strings', () => {
    const fields: readonly FieldConfig[] = [
      field.slug({ name: 'slug', required: true })
    ]
    const schema = generateZodSchema(fields)

    expect(schema.safeParse({ slug: 'hello-world' }).success).toBe(true)
    expect(schema.safeParse({ slug: 123 }).success).toBe(false)
  })

  it('validates relation fields as UUID strings', () => {
    const fields: readonly FieldConfig[] = [
      field.relation({ name: 'author', relationTo: 'users', required: true })
    ]
    const schema = generateZodSchema(fields)

    expect(schema.safeParse({ author: '550e8400-e29b-41d4-a716-446655440000' }).success).toBe(true)
    expect(schema.safeParse({ author: 'not-a-uuid' }).success).toBe(false)
  })

  it('validates media fields as UUID strings', () => {
    const fields: readonly FieldConfig[] = [
      field.media({ name: 'image', relationTo: 'media', required: true })
    ]
    const schema = generateZodSchema(fields)

    expect(schema.safeParse({ image: '550e8400-e29b-41d4-a716-446655440000' }).success).toBe(true)
  })

  it('validates group fields with nested schema', () => {
    const fields: readonly FieldConfig[] = [
      field.group({
        name: 'seo',
        fields: [
          field.text({ name: 'metaTitle', required: true }),
          field.textarea({ name: 'metaDescription' })
        ]
      })
    ]
    const schema = generateZodSchema(fields)

    expect(schema.safeParse({ seo: { metaTitle: 'Hello' } }).success).toBe(true)
    expect(schema.safeParse({ seo: {} }).success).toBe(false) // metaTitle is required
    expect(schema.safeParse({}).success).toBe(true) // group itself is optional by default
  })

  it('handles textarea fields like text', () => {
    const fields: readonly FieldConfig[] = [
      field.textarea({ name: 'body', required: true, minLength: 10 })
    ]
    const schema = generateZodSchema(fields)

    expect(schema.safeParse({ body: 'Short' }).success).toBe(false)
    expect(schema.safeParse({ body: 'Long enough text' }).success).toBe(true)
  })

  it('handles multiple fields together', () => {
    const fields: readonly FieldConfig[] = [
      field.text({ name: 'title', required: true }),
      field.slug({ name: 'slug', required: true }),
      field.boolean({ name: 'published' }),
      field.number({ name: 'order' })
    ]
    const schema = generateZodSchema(fields)

    expect(schema.safeParse({ title: 'Hello', slug: 'hello' }).success).toBe(true)
    expect(schema.safeParse({ slug: 'hello' }).success).toBe(false) // missing title
  })
})

// null on an optional boolean means "no value", as on the other optional fields
describe('optional boolean: null is no value', () => {
  it('accepts null on an optional boolean and keeps it null', () => {
    const result = generateZodSchema([field.boolean({ name: 'featured', defaultValue: true })]).safeParse({ featured: null })
    expect(result.success).toBe(true)
    expect(result.data).toEqual({ featured: null })
  })

  it('still refuses null on a required boolean', () => {
    expect(generateZodSchema([field.boolean({ name: 'featured', required: true })]).safeParse({ featured: null }).success).toBe(false)
  })
})

// A cleared editor posts its empty document, never ''
describe('required richtext: an empty editor document is blank', () => {
  const schema = generateZodSchema([field.richtext({ name: 'body', required: true })])

  it.each(['<p></p>', '<p><br></p>', '<p> &nbsp; </p>', '<h2></h2><p></p>', ''])('refuses %j with "Required"', (body) => {
    const result = schema.safeParse({ body })
    expect(result.success).toBe(false)
    expect(result.error?.issues[0]?.message).toBe('Required')
  })

  it.each(['<p>Hi</p>', '<p><img src="/a.png" alt=""></p>', '<hr>', '<p>&amp;</p>'])('accepts %j', (body) => {
    expect(schema.safeParse({ body }).success).toBe(true)
  })

  it('leaves an empty document on an optional richtext alone', () => {
    const optional = generateZodSchema([field.richtext({ name: 'body' })])
    const result = optional.safeParse({ body: '<p></p>' })
    expect(result.success && result.data.body).toBe('<p></p>')
  })
})

describe('generatePartialSchema()', () => {
  it('makes all fields optional for partial updates', () => {
    const fields: readonly FieldConfig[] = [
      field.text({ name: 'title', required: true }),
      field.number({ name: 'order', required: true })
    ]
    const schema = generatePartialSchema(fields)

    expect(schema.safeParse({}).success).toBe(true)
    expect(schema.safeParse({ title: 'Updated' }).success).toBe(true)
    expect(schema.safeParse({ order: 5 }).success).toBe(true)
  })

  it('still validates types on provided fields', () => {
    const fields: readonly FieldConfig[] = [
      field.number({ name: 'order', required: true, min: 0 })
    ]
    const schema = generatePartialSchema(fields)

    expect(schema.safeParse({ order: 'abc' }).success).toBe(false)
    expect(schema.safeParse({ order: -1 }).success).toBe(false)
  })
})

describe('UUID field empty string handling', () => {
  it('accepts empty string for optional relation field (converts to null)', () => {
    const fields: readonly FieldConfig[] = [
      field.relation({ name: 'category', relationTo: 'categories' })
    ]
    const schema = generateZodSchema(fields)
    const result = schema.safeParse({ category: '' })
    expect(result.success).toBe(true)
  })

  it('rejects empty string for required relation field', () => {
    const fields: readonly FieldConfig[] = [
      field.relation({ name: 'category', relationTo: 'categories', required: true })
    ]
    const schema = generateZodSchema(fields)
    const result = schema.safeParse({ category: '' })
    expect(result.success).toBe(false)
  })

  it('accepts empty string for optional media field (converts to null)', () => {
    const fields: readonly FieldConfig[] = [
      field.media({ name: 'image', relationTo: 'media' })
    ]
    const schema = generateZodSchema(fields)
    const result = schema.safeParse({ image: '' })
    expect(result.success).toBe(true)
  })

  it('still accepts valid UUID for optional relation field', () => {
    const fields: readonly FieldConfig[] = [
      field.relation({ name: 'category', relationTo: 'categories' })
    ]
    const schema = generateZodSchema(fields)
    const result = schema.safeParse({ category: '550e8400-e29b-41d4-a716-446655440000' })
    expect(result.success).toBe(true)
  })
})

describe('generateDraftSchema()', () => {
  it('makes all required fields optional', () => {
    const fields: FieldConfig[] = [
      { type: 'text', name: 'title', required: true },
      { type: 'text', name: 'body', required: true },
      { type: 'boolean', name: 'published' }
    ]
    const schema = generateDraftSchema(fields)
    // Should accept empty object (all fields optional)
    const result = schema.safeParse({})
    expect(result.success).toBe(true)
  })

  it('still validates field types when values are provided', () => {
    const fields: FieldConfig[] = [
      { type: 'number', name: 'count', required: true },
      { type: 'text', name: 'title', required: true }
    ]
    const schema = generateDraftSchema(fields)
    // Valid partial data
    const validResult = schema.safeParse({ title: 'Draft title' })
    expect(validResult.success).toBe(true)
  })

  it('accepts completely empty object for draft save', () => {
    const fields: FieldConfig[] = [
      { type: 'text', name: 'title', required: true },
      { type: 'text', name: 'slug', required: true, unique: true },
      { type: 'richtext', name: 'body', required: true }
    ]
    const schema = generateDraftSchema(fields)
    const result = schema.safeParse({})
    expect(result.success).toBe(true)
  })

  it('rejects invalid field types even in draft mode', () => {
    const fields: FieldConfig[] = [
      { type: 'email', name: 'contactEmail', required: true }
    ]
    const schema = generateDraftSchema(fields)
    // Providing an invalid email should still fail
    const result = schema.safeParse({ contactEmail: 'not-an-email' })
    expect(result.success).toBe(false)
  })
})

describe('generateLocalizedSchema()', () => {
  it('accepts locale object for localized text fields', () => {
    const fields: FieldConfig[] = [
      field.text({ name: 'title', required: true, localized: true }),
      field.text({ name: 'slug', required: true })
    ]
    const schema = generateLocalizedSchema(fields)
    const result = schema.safeParse({
      title: { en: 'Hello', es: 'Hola' },
      slug: 'hello'
    })
    expect(result.success).toBe(true)
  })

  it('rejects plain string for localized field in multi-locale mode', () => {
    const fields: FieldConfig[] = [
      field.text({ name: 'title', required: true, localized: true })
    ]
    const schema = generateLocalizedSchema(fields)
    const result = schema.safeParse({ title: 'plain string' })
    expect(result.success).toBe(false)
  })

  it('non-localized fields validate normally', () => {
    const fields: FieldConfig[] = [
      field.text({ name: 'title', localized: true }),
      field.boolean({ name: 'published' })
    ]
    const schema = generateLocalizedSchema(fields)
    const result = schema.safeParse({
      title: { en: 'Hello' },
      published: true
    })
    expect(result.success).toBe(true)
  })

  it('rejects invalid values inside locale object', () => {
    const fields: FieldConfig[] = [
      field.number({ name: 'price', required: true, localized: true })
    ]
    const schema = generateLocalizedSchema(fields)
    const result = schema.safeParse({
      price: { en: 'not a number' }
    })
    expect(result.success).toBe(false)
  })

  it('optional localized fields can be omitted', () => {
    const fields: FieldConfig[] = [
      field.text({ name: 'subtitle', localized: true })
    ]
    const schema = generateLocalizedSchema(fields)
    const result = schema.safeParse({})
    expect(result.success).toBe(true)
  })
})

describe('generateConditionalSchema()', () => {
  it('excludes field whose condition returns false', () => {
    const fields: readonly FieldConfig[] = [
      field.text({ name: 'type', required: true }),
      field.text({
        name: 'extra',
        required: true,
        condition: (data) => data['type'] === 'premium'
      })
    ]
    const formData = { type: 'free' }
    const schema = generateConditionalSchema(fields, formData)
    // 'extra' should be excluded: required but absent data passes validation
    const result = schema.safeParse({ type: 'free' })
    expect(result.success).toBe(true)
  })

  it('includes fields without a condition', () => {
    const fields: readonly FieldConfig[] = [
      field.text({ name: 'title', required: true })
    ]
    const formData = {}
    const schema = generateConditionalSchema(fields, formData)
    const result = schema.safeParse({})
    expect(result.success).toBe(false) // title required, should still fail
  })

  it('includes field whose condition returns true', () => {
    const fields: readonly FieldConfig[] = [
      field.text({ name: 'type', required: true }),
      field.text({
        name: 'extra',
        required: true,
        condition: (data) => data['type'] === 'premium'
      })
    ]
    const formData = { type: 'premium' }
    const schema = generateConditionalSchema(fields, formData)
    // 'extra' visible and required — missing value should fail
    const result = schema.safeParse({ type: 'premium' })
    expect(result.success).toBe(false)
  })

  it('hidden required field does NOT cause validation failure', () => {
    const fields: readonly FieldConfig[] = [
      field.text({ name: 'category', required: true }),
      field.text({
        name: 'secretField',
        required: true,
        condition: (data) => data['category'] === 'special'
      })
    ]
    const formData = { category: 'normal' }
    const schema = generateConditionalSchema(fields, formData)
    const result = schema.safeParse({ category: 'normal' })
    expect(result.success).toBe(true)
  })

  it('visible required field still validates normally', () => {
    const fields: readonly FieldConfig[] = [
      field.text({ name: 'category', required: true }),
      field.text({
        name: 'secretField',
        required: true,
        condition: (data) => data['category'] === 'special'
      })
    ]
    const formData = { category: 'special' }
    const schema = generateConditionalSchema(fields, formData)
    // secretField is visible, required, and missing — should fail
    const result = schema.safeParse({ category: 'special' })
    expect(result.success).toBe(false)
  })

  it('includes fields with no condition property set', () => {
    const fields: readonly FieldConfig[] = [
      field.text({ name: 'title', required: true }),
      field.number({ name: 'order', required: true })
    ]
    const schema = generateConditionalSchema(fields, {})
    // both required, both absent — should fail
    const result = schema.safeParse({})
    expect(result.success).toBe(false)
  })
})

describe('generateConditionalPartialSchema()', () => {
  it('excludes hidden field from partial schema', () => {
    const fields: readonly FieldConfig[] = [
      field.text({ name: 'type', required: true }),
      field.text({
        name: 'extra',
        required: true,
        condition: (data) => data['type'] === 'premium'
      })
    ]
    const formData = { type: 'free' }
    const schema = generateConditionalPartialSchema(fields, formData)
    // 'extra' excluded; as partial, 'type' is optional too — empty passes
    const result = schema.safeParse({})
    expect(result.success).toBe(true)
  })

  it('validates provided fields in partial schema', () => {
    const fields: readonly FieldConfig[] = [
      field.number({ name: 'count', required: true })
    ]
    const schema = generateConditionalPartialSchema(fields, {})
    // No condition, partial means optional, but type still validates if provided
    expect(schema.safeParse({}).success).toBe(true)
    expect(schema.safeParse({ count: 'not-a-number' }).success).toBe(false)
  })
})

describe('Email field empty string handling', () => {
  it('accepts empty string for optional email field (converts to null)', () => {
    const fields: readonly FieldConfig[] = [
      field.email({ name: 'contact' })
    ]
    const schema = generateZodSchema(fields)
    const result = schema.safeParse({ contact: '' })
    expect(result.success).toBe(true)
  })

  it('rejects invalid email for optional email field', () => {
    const fields: readonly FieldConfig[] = [
      field.email({ name: 'contact' })
    ]
    const schema = generateZodSchema(fields)
    const result = schema.safeParse({ contact: 'not-an-email' })
    expect(result.success).toBe(false)
  })

  it('accepts valid email for optional email field', () => {
    const fields: readonly FieldConfig[] = [
      field.email({ name: 'contact' })
    ]
    const schema = generateZodSchema(fields)
    const result = schema.safeParse({ contact: 'user@example.com' })
    expect(result.success).toBe(true)
  })

  it('rejects empty string for required email field', () => {
    const fields: readonly FieldConfig[] = [
      field.email({ name: 'contact', required: true })
    ]
    const schema = generateZodSchema(fields)
    const result = schema.safeParse({ contact: '' })
    expect(result.success).toBe(false)
  })
})
