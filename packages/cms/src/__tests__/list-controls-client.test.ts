// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderListView } from '../admin/list-view.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'

// #388: the select filters and the locale selector used inline onchange handlers, which the
// admin CSP (scripts by nonce only) blocks, and nothing listened to the select-all box.

const posts = collection({
  slug: 'posts',
  fields: [
    field.text({ name: 'title', required: true, localized: true }),
    field.select({ name: 'category', options: [{ label: 'News', value: 'news' }, { label: 'Blog', value: 'blog' }] })
  ],
  versions: { drafts: true }
})

const docs = [
  { id: 'a1', title: 'One', category: 'news', _status: 'draft' },
  { id: 'b2', title: 'Two', category: 'blog', _status: 'published' },
  { id: 'c3', title: 'Three', category: 'news', _status: 'draft' }
]

function render (): string {
  return renderListView({
    col: posts,
    docs,
    localeConfig: { currentLocale: 'en', locales: [{ code: 'en', label: 'English' }, { code: 'de', label: 'Deutsch' }] }
  })
}

function rowChecks (): HTMLInputElement[] {
  return [...document.querySelectorAll<HTMLInputElement>('.bulk-row-check')]
}

function selectAll (): HTMLInputElement {
  return document.querySelector<HTMLInputElement>('.bulk-select-all')!
}

function toggle (input: HTMLInputElement, checked: boolean): void {
  input.checked = checked
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

describe('list view markup', () => {
  it('renders no inline event handler attributes', () => {
    expect(render()).not.toMatch(/\son[a-z]+=/i)
  })
})

describe('list controls client', () => {
  let navigate: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    document.body.innerHTML = render()
    navigate = vi.fn()
    const { initListControls } = await import('../admin/editor/list-controls-client.js')
    initListControls(document, { navigate, search: '?sort=title&dir=asc' })
  })

  it('submits the filter form when a select filter changes', () => {
    const form = document.querySelector<HTMLFormElement>('form.list-filters')!
    const submitted = vi.fn((e: Event) => e.preventDefault())
    form.addEventListener('submit', submitted)
    const select = form.querySelector<HTMLSelectElement>('select[name="filter_category"]')!
    select.value = 'blog'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    expect(submitted).toHaveBeenCalledOnce()
  })

  it('switches the locale and keeps the other query parameters', () => {
    const select = document.querySelector<HTMLSelectElement>('.locale-selector')!
    select.value = 'de'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    expect(navigate).toHaveBeenCalledWith('?sort=title&dir=asc&locale=de')
  })

  it('checks every row when select all is checked, and clears them again', () => {
    const seen = vi.fn()
    for (const cb of rowChecks()) cb.addEventListener('change', seen)
    toggle(selectAll(), true)
    expect(rowChecks().map(cb => cb.checked)).toEqual([true, true, true])
    // The bulk bar counts rows from change events, so each row must announce itself
    expect(seen).toHaveBeenCalledTimes(3)
    toggle(selectAll(), false)
    expect(rowChecks().map(cb => cb.checked)).toEqual([false, false, false])
  })

  it('shows select all as partial when only some rows are checked', () => {
    toggle(rowChecks()[0]!, true)
    expect(selectAll().checked).toBe(false)
    expect(selectAll().indeterminate).toBe(true)
    toggle(rowChecks()[1]!, true)
    toggle(rowChecks()[2]!, true)
    expect(selectAll().checked).toBe(true)
    expect(selectAll().indeterminate).toBe(false)
  })
})
