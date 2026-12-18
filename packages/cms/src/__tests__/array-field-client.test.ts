// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from 'vitest'
import { renderFieldInput } from '../admin/field-renderers.js'
import { decodeAdminForm } from '../admin/form-body.js'
import { field } from '../schema/fields.js'

// #388: the array field rendered a "+ Add row" button nothing listened to, and never showed
// the rows it already had, so an array could only be edited by posting JSON by hand.

const items = field.array({
  name: 'items',
  label: 'Items',
  fields: [
    field.text({ name: 'label', required: true }),
    field.number({ name: 'qty' }),
    field.boolean({ name: 'done' })
  ]
})

function mount (value: string): HTMLFormElement {
  document.body.innerHTML = `<form class="admin-form">${renderFieldInput(items, value)}</form>`
  return document.querySelector<HTMLFormElement>('form')!
}

function hidden (): HTMLInputElement {
  return document.querySelector<HTMLInputElement>('.array-field > input[type="hidden"][name="items"]')!
}

function rows (): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('.array-rows > .array-row')]
}

function input (row: HTMLElement, key: string): HTMLInputElement {
  return row.querySelector<HTMLInputElement>(`input[name$="[${key}]"]:not([type="hidden"])`)!
}

function type (el: HTMLInputElement, value: string): void {
  el.value = value
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

function decoded (form: HTMLFormElement): unknown {
  const params = new URLSearchParams()
  for (const [k, v] of new FormData(form).entries()) {
    if (typeof v === 'string') params.append(k, v)
  }
  return decodeAdminForm([items], params).items
}

describe('array field markup', () => {
  it('renders the rows it already has with their values', () => {
    mount(JSON.stringify([{ label: 'First', qty: 2, done: true }, { label: 'Second' }]))
    expect(rows()).toHaveLength(2)
    expect(input(rows()[0]!, 'label').value).toBe('First')
    expect(input(rows()[0]!, 'qty').value).toBe('2')
    expect(input(rows()[0]!, 'done').checked).toBe(true)
    expect(input(rows()[1]!, 'label').value).toBe('Second')
  })

  it('keeps the blank row in a template so it is not posted or validated', () => {
    const form = mount('')
    expect(rows()).toHaveLength(0)
    expect(document.querySelector('template.array-row-template')).not.toBeNull()
    expect([...new FormData(form).keys()]).toEqual(['items'])
  })
})

describe('array field client', () => {
  beforeEach(async () => {
    const { initArrayFields } = await import('../admin/editor/array-field-client.js')
    mount(JSON.stringify([{ label: 'First', qty: 2, done: true }]))
    initArrayFields(document)
  })

  it('adds a row on "+ Add row" and saves what is typed into it', () => {
    document.querySelector<HTMLButtonElement>('.array-add')!.click()
    expect(rows()).toHaveLength(2)
    type(input(rows()[1]!, 'label'), 'Second')
    type(input(rows()[1]!, 'qty'), '5')
    expect(decoded(document.querySelector('form')!)).toEqual([
      { label: 'First', qty: '2', done: 'true' },
      { label: 'Second', qty: '5', done: 'false' }
    ])
  })

  it('gives added rows their own input names', () => {
    document.querySelector<HTMLButtonElement>('.array-add')!.click()
    document.querySelector<HTMLButtonElement>('.array-add')!.click()
    const names = rows().map(r => input(r, 'label').name)
    expect(new Set(names).size).toBe(3)
  })

  it('removes a row', () => {
    document.querySelector<HTMLButtonElement>('.array-add')!.click()
    type(input(rows()[1]!, 'label'), 'Second')
    rows()[0]!.querySelector<HTMLButtonElement>('.array-remove')!.click()
    expect(rows()).toHaveLength(1)
    // An empty input leaves its key out, so an optional number is not coerced to 0
    expect(JSON.parse(hidden().value)).toEqual([{ label: 'Second', done: 'false' }])
  })

  it('saves a checkbox change', () => {
    const done = input(rows()[0]!, 'done')
    done.checked = false
    done.dispatchEvent(new Event('change', { bubbles: true }))
    expect(JSON.parse(hidden().value)).toEqual([{ label: 'First', qty: '2', done: 'false' }])
  })

  it('posts an empty list after the last row is removed', () => {
    rows()[0]!.querySelector<HTMLButtonElement>('.array-remove')!.click()
    expect(decoded(document.querySelector('form')!)).toEqual([])
  })
})
