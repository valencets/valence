import { describe, it, expect } from 'vitest'
import { decodeAdminForm, toFormSnapshot } from '../admin/form-body.js'
import { renderFieldInput } from '../admin/field-renderers.js'
import { renderEditView } from '../admin/edit-view.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'
import { generateZodSchema } from '../validation/zod-generator.js'

// #389: the admin form posts strings, one value per key, so array, blocks, multiselect
// and group fields failed validation or were dropped.

const fields = [
  field.text({ name: 'title', required: true }),
  field.boolean({ name: 'featured' }),
  field.array({ name: 'items', fields: [field.text({ name: 'label' })] }),
  field.blocks({ name: 'content', blocks: [{ slug: 'hero', fields: [field.text({ name: 'heading' })] }] }),
  field.multiselect({ name: 'tags', options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }] }),
  field.group({
    name: 'seo',
    fields: [
      field.text({ name: 'metaTitle' }),
      field.multiselect({ name: 'robots', options: [{ label: 'No index', value: 'noindex' }, { label: 'No follow', value: 'nofollow' }] }),
      field.group({ name: 'og', fields: [field.text({ name: 'image' })] })
    ]
  }),
  field.row({ name: 'meta', fields: [field.text({ name: 'subtitle' })] })
]

function decode (body: string): Record<string, unknown> {
  return decodeAdminForm(fields, new URLSearchParams(body))
}

describe('decodeAdminForm (#389)', () => {
  it('keeps plain fields and form controls as strings, last value winning like before', () => {
    expect(decode('title=Hi&featured=false&featured=true&_csrf=tok&_action=draft&subtitle=Sub')).toEqual({
      title: 'Hi', featured: 'true', _csrf: 'tok', _action: 'draft', subtitle: 'Sub'
    })
  })

  it('reads every multiselect value and drops the empty marker the form always sends', () => {
    expect(decode('tags=&tags=a&tags=b').tags).toEqual(['a', 'b'])
    expect(decode('tags=').tags).toEqual([])
  })

  it('leaves a multiselect out when the form did not send it at all', () => {
    expect('tags' in decode('title=x')).toBe(false)
  })

  it('parses array and blocks JSON, and treats an empty hidden input as no rows', () => {
    const body = new URLSearchParams({
      items: JSON.stringify([{ label: 'one' }]),
      content: JSON.stringify([{ blockType: 'hero', heading: 'Hi' }])
    }).toString()
    expect(decode(body)).toMatchObject({ items: [{ label: 'one' }], content: [{ blockType: 'hero', heading: 'Hi' }] })
    expect(decode('items=&content=')).toMatchObject({ items: [], content: [] })
  })

  it('passes text that is not JSON through, so validation rejects it', () => {
    const decoded = decode('title=x&items=not+json')
    expect(decoded.items).toBe('not json')
    expect(generateZodSchema(fields).safeParse(decoded).success).toBe(false)
  })

  it('builds groups, nested groups and multiselects inside groups from bracketed names', () => {
    const body = 'seo%5BmetaTitle%5D=Meta&seo%5Brobots%5D=&seo%5Brobots%5D=noindex&seo%5Bog%5D%5Bimage%5D=pic.png'
    expect(decode(body).seo).toEqual({ metaTitle: 'Meta', robots: ['noindex'], og: { image: 'pic.png' } })
  })

  it('does not let a bracketed name reach the data as its own key', () => {
    expect(Object.keys(decode('seo%5BmetaTitle%5D=Meta'))).toEqual(['seo'])
  })

  it('decodes a whole posted form into data that passes the collection schema', () => {
    const body = new URLSearchParams([
      ['title', 'Full'], ['items', '[]'], ['content', ''], ['tags', ''], ['tags', 'b'],
      ['seo[metaTitle]', 'M'], ['seo[robots]', ''], ['seo[og][image]', '']
    ]).toString()
    const result = generateZodSchema(fields).safeParse(decode(body))
    expect(result.success).toBe(true)
  })
})

describe('toFormSnapshot (#389)', () => {
  it('turns decoded values back into the strings the form renders', () => {
    expect(toFormSnapshot({ title: 'T', items: [{ label: 'one' }], tags: ['a'], seo: { metaTitle: 'M' }, n: 3 })).toEqual({
      title: 'T', items: '[{"label":"one"}]', tags: '["a"]', seo: '{"metaTitle":"M"}', n: '3'
    })
  })
})

describe('admin form inputs for structured fields (#389)', () => {
  const seo = fields.find(f => f.name === 'seo')
  const tags = fields.find(f => f.name === 'tags')

  it('names group children after the group so they post as one value', () => {
    const html = renderFieldInput(seo!, '')
    expect(html).toContain('name="seo[metaTitle]"')
    expect(html).toContain('name="seo[og][image]"')
    expect(html).not.toContain('name="metaTitle"')
  })

  it('fills group children from the stored group value', () => {
    const html = renderFieldInput(seo!, JSON.stringify({ metaTitle: 'Stored', robots: ['nofollow'], og: { image: 'x.png' } }))
    expect(html).toContain('value="Stored"')
    expect(html).toContain('value="x.png"')
    expect(html).toMatch(/<option value="nofollow" selected>/)
  })

  it('sends an empty marker with every multiselect so clearing it can be saved', () => {
    const html = renderFieldInput(tags!, '')
    expect(html).toContain('<input type="hidden" name="tags" value="">')
  })

  it('selects stored multiselect values, including ones with commas', () => {
    const withComma = field.multiselect({ name: 'sizes', options: [{ label: 'S, M', value: 's,m' }, { label: 'L', value: 'l' }] })
    const html = renderFieldInput(withComma, JSON.stringify(['s,m']))
    expect(html).toMatch(/<option value="s,m" selected>/)
    expect(html).not.toMatch(/<option value="l" selected>/)
  })

  it('renders stored arrays, blocks, groups and nested layout fields as the edit form values', () => {
    const col = collection({ slug: 'things', fields })
    const html = renderEditView(col, {
      id: 'abc',
      title: 'T',
      items: [{ label: 'one' }],
      content: [{ blockType: 'hero', heading: 'Hi' }],
      tags: ['b'],
      seo: { metaTitle: 'M' },
      subtitle: 'Sub'
    })
    expect(html).not.toContain('[object Object]')
    expect(html).toContain(`name="items" value="${'[{&quot;label&quot;:&quot;one&quot;}]'}"`)
    expect(html).toContain('value="Hi"')
    expect(html).toMatch(/<option value="b" selected>/)
    expect(html).toContain('name="seo[metaTitle]" value="M"')
    expect(html).toContain('name="subtitle" value="Sub"')
  })
})
