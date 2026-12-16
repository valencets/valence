import { describe, it, expect } from 'vitest'
import { applyFieldDefaults, defaultFormValues } from '../schema/field-defaults.js'
import { field } from '../schema/fields.js'
import { collection } from '../schema/collection.js'
import { renderEditView } from '../admin/edit-view.js'
import { generateOpenApiSpec } from '../api/openapi.js'
import { createCollectionRegistry } from '../schema/registry.js'

// `defaultValue` was declared on every field and read by nothing: a create that left a
// field out stored NULL (or failed NOT NULL), and the admin new form started empty.
// A default fills a field the create leaves out; a value the caller gives, null and ''
// included, is the caller's and keeps its meaning.

const fields = [
  field.text({ name: 'title', required: true }),
  field.select({ name: 'role', required: true, defaultValue: 'editor', options: [{ label: 'Admin', value: 'admin' }, { label: 'Editor', value: 'editor' }] }),
  field.number({ name: 'seats', defaultValue: 20 }),
  field.boolean({ name: 'open', defaultValue: true }),
  field.text({ name: 'note', defaultValue: 'none yet' }),
  field.row({ name: 'r', fields: [field.text({ name: 'city', defaultValue: 'Austin' })] }),
  field.password({ name: 'secret', defaultValue: 'hunter2' })
]

describe('applyFieldDefaults()', () => {
  it('fills every field the data leaves out, including fields inside a row', () => {
    expect(applyFieldDefaults(fields, { title: 'T' })).toEqual({
      title: 'T', role: 'editor', seats: 20, open: true, note: 'none yet', city: 'Austin'
    })
  })

  it('treats an undefined value as left out', () => {
    expect(applyFieldDefaults(fields, { title: 'T', seats: undefined }).seats).toBe(20)
  })

  it('keeps a value the caller gave: null, "", 0 and false win over the default', () => {
    const out = applyFieldDefaults(fields, { title: 'T', seats: 0, open: false, note: '', role: null })
    expect(out.seats).toBe(0)
    expect(out.open).toBe(false)
    expect(out.note).toBe('')
    expect(out.role).toBeNull()
  })

  it('never fills a password from a default', () => {
    expect(applyFieldDefaults(fields, {})).not.toHaveProperty('secret')
  })

  it('adds nothing for fields without a default or with a null default', () => {
    const out = applyFieldDefaults([field.text({ name: 'a' }), field.text({ name: 'b', defaultValue: null })], {})
    expect(out).toEqual({})
  })
})

describe('defaultFormValues()', () => {
  it('gives the form string of each default', () => {
    expect(defaultFormValues(fields)).toEqual({ role: 'editor', seats: '20', open: 'true', note: 'none yet', city: 'Austin' })
  })
})

describe('admin new form', () => {
  const col = collection({ slug: 'people', fields })

  it('starts with the defaults filled in', () => {
    const html = renderEditView(col, null, 'tok')
    expect(html).toContain('<option value="editor" selected>')
    expect(html).toMatch(/name="seats"[^>]*value="20"/)
    expect(html).toMatch(/type="checkbox" name="open" value="true" checked/)
    expect(html).toMatch(/name="note"[^>]*value="none yet"/)
    expect(html).toMatch(/name="city"[^>]*value="Austin"/)
    expect(html).not.toContain('hunter2')
  })

  it('shows the stored value on the edit form, not the default', () => {
    const html = renderEditView(col, { id: '1', title: 'T', role: 'admin', seats: null, open: false, note: null, city: null }, 'tok')
    expect(html).toContain('<option value="admin" selected>')
    expect(html).not.toMatch(/name="seats"[^>]*value="20"/)
    expect(html).not.toMatch(/type="checkbox" name="open" value="true" checked/)
    expect(html).not.toContain('none yet')
  })

  it('still shows every conditional field on a new form', () => {
    const conditional = collection({
      slug: 'cond',
      fields: [
        field.select({ name: 'kind', defaultValue: 'a', options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }] }),
        field.text({ name: 'url', condition: (d) => d.kind === 'b' })
      ]
    })
    expect(renderEditView(conditional, null, 'tok')).toContain('name="url"')
  })
})

describe('OpenAPI input schema', () => {
  it('does not require a field that has a default, and states the default', () => {
    const registry = createCollectionRegistry()
    registry.register(collection({ slug: 'people', fields }))
    const spec = generateOpenApiSpec(registry)
    const input = spec.components.schemas.peopleInput as { required?: readonly string[], properties: Record<string, { default?: unknown }> }
    expect(input.required).toEqual(['title'])
    expect(input.properties.role?.default).toBe('editor')
    expect(input.properties.seats?.default).toBe(20)
  })
})
