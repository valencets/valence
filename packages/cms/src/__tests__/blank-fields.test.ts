import { describe, it, expect } from 'vitest'
import { generateZodSchema, generatePartialSchema, generateDraftSchema } from '../validation/zod-generator.js'
import { field } from '../schema/fields.js'
import { renderFieldInput } from '../admin/field-renderers.js'

// The admin form posts '' for every empty input. An emptied optional field must
// clear the stored value (null), and a required field must not accept a blank.

const UUID = '550e8400-e29b-41d4-a716-446655440000'

function issueText (result: { success: boolean, error?: { issues: ReadonlyArray<{ path: PropertyKey[], message: string }> } }): string {
  return (result.error?.issues ?? []).map(i => `${i.path.join('.')}: ${i.message}`).join('; ')
}

describe('optional number fields', () => {
  const schemas = [
    ['create', generateZodSchema([field.number({ name: 'price', hasDecimals: true })])],
    ['update', generatePartialSchema([field.number({ name: 'price', hasDecimals: true })])]
  ] as const

  for (const [label, schema] of schemas) {
    it(`stores null for an emptied value (${label})`, () => {
      for (const blank of ['', '   ', null]) {
        const result = schema.safeParse({ price: blank })
        expect(result.success).toBe(true)
        expect(result.data?.price).toBeNull()
      }
    })

    it(`keeps an explicit 0 (${label})`, () => {
      expect(schema.safeParse({ price: '0' }).data?.price).toBe(0)
      expect(schema.safeParse({ price: 0 }).data?.price).toBe(0)
    })

    it(`still coerces a numeric string and rejects text (${label})`, () => {
      expect(schema.safeParse({ price: '12.5' }).data?.price).toBe(12.5)
      expect(schema.safeParse({ price: 'abc' }).success).toBe(false)
    })
  }

  it('leaves a missing value out', () => {
    const result = generatePartialSchema([field.number({ name: 'price' })]).safeParse({})
    expect(result.success).toBe(true)
    expect(result.data).not.toHaveProperty('price')
  })
})

describe('required number fields', () => {
  it('rejects a blank with a field message, on create, update and draft', () => {
    const fields = [field.number({ name: 'count', required: true })]
    for (const schema of [generateZodSchema(fields), generatePartialSchema(fields), generateDraftSchema(fields)]) {
      for (const blank of ['', '  ', null]) {
        const result = schema.safeParse({ count: blank })
        expect(result.success).toBe(false)
        expect(issueText(result)).toBe('count: Required')
      }
    }
  })

  it('keeps an explicit 0', () => {
    const schema = generateZodSchema([field.number({ name: 'count', required: true })])
    expect(schema.safeParse({ count: '0' }).data?.count).toBe(0)
  })
})

describe('required text fields', () => {
  for (const type of ['text', 'textarea'] as const) {
    it(`rejects '' and whitespace with a field message (${type})`, () => {
      const fields = [field[type]({ name: 'title', required: true })]
      for (const schema of [generateZodSchema(fields), generatePartialSchema(fields), generateDraftSchema(fields)]) {
        for (const blank of ['', '   ', '\n\t']) {
          const result = schema.safeParse({ title: blank })
          expect(result.success).toBe(false)
          expect(issueText(result)).toBe('title: Required')
        }
      }
    })
  }

  it('keeps the value as sent, spaces included', () => {
    const schema = generateZodSchema([field.text({ name: 'title', required: true })])
    expect(schema.safeParse({ title: '  Hello ' }).data?.title).toBe('  Hello ')
  })

  it('still lets an optional text be emptied to an empty string', () => {
    const schema = generatePartialSchema([field.text({ name: 'subtitle' })])
    expect(schema.safeParse({ subtitle: '' }).data?.subtitle).toBe('')
  })
})

describe('optional date, select and relation fields clear to null', () => {
  const fields = [
    field.date({ name: 'due' }),
    field.select({ name: 'kind', options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }] }),
    field.relation({ name: 'parent', relationTo: 'things' }),
    field.media({ name: 'image', relationTo: 'media' })
  ]

  for (const schema of [generateZodSchema(fields), generatePartialSchema(fields)]) {
    it('turns an empty or null value into null', () => {
      for (const blank of ['', null]) {
        const result = schema.safeParse({ due: blank, kind: blank, parent: blank, image: blank })
        expect(result.success).toBe(true)
        expect(result.data).toEqual({ due: null, kind: null, parent: null, image: null })
      }
    })

    it('keeps real values and still rejects bad ones', () => {
      const ok = schema.safeParse({ due: '2026-12-16', kind: 'b', parent: UUID, image: UUID })
      expect(ok.data).toEqual({ due: '2026-12-16', kind: 'b', parent: UUID, image: UUID })
      expect(schema.safeParse({ kind: 'zzz' }).success).toBe(false)
      expect(schema.safeParse({ parent: 'not-a-uuid' }).success).toBe(false)
    })
  }

  it('still rejects blanks when the field is required', () => {
    const schema = generateZodSchema([
      field.date({ name: 'due', required: true }),
      field.select({ name: 'kind', required: true, options: [{ label: 'A', value: 'a' }] }),
      field.relation({ name: 'parent', relationTo: 'things', required: true })
    ])
    const result = schema.safeParse({ due: '  ', kind: '', parent: '' })
    expect(result.success).toBe(false)
    expect(result.error?.issues.map(i => i.path.join('.')).sort()).toEqual(['due', 'kind', 'parent'])
  })
})

describe('admin select input', () => {
  const options = [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }]

  it('offers an empty choice for an optional select, chosen when nothing is stored', () => {
    const html = renderFieldInput(field.select({ name: 'kind', options }), '')
    expect(html).toContain('<option value="" selected>')
    expect(html.indexOf('value=""')).toBeLessThan(html.indexOf('value="a"'))
  })

  it('does not select the empty choice when a value is stored', () => {
    const html = renderFieldInput(field.select({ name: 'kind', options }), 'b')
    expect(html).toContain('<option value="">')
    expect(html).toContain('<option value="b" selected>')
  })

  it('has no empty choice for a required select', () => {
    const html = renderFieldInput(field.select({ name: 'kind', required: true, options }), '')
    expect(html).not.toContain('value=""')
  })

  // A value no longer among the options was shown as None (or the first option), so saving
  // the form changed it without a word. Kept and selected, the save names the field instead.
  it.each([false, true])('keeps a stored value that is no longer an option selected (required: %s)', (required) => {
    const html = renderFieldInput(field.select({ name: 'kind', required, options }), 'old<x>')
    expect(html).toContain('<option value="old&lt;x&gt;" selected>old&lt;x&gt; (not an option)</option>')
    expect(html).not.toContain('<option value="" selected>')
  })

  // Same for a multiselect: a stored value no longer among the options was not rendered, so
  // saving the form dropped it without a word
  it('keeps stored multiselect values that are no longer options selected', () => {
    const html = renderFieldInput(field.multiselect({ name: 'tags', options }), JSON.stringify(['b', 'old<x>']))
    expect(html).toContain('<option value="b" selected>')
    expect(html).toContain('<option value="old&lt;x&gt;" selected>old&lt;x&gt; (not an option)</option>')
  })
})
