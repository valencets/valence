// Array fields in the admin form. Rows are plain inputs named `field[i][child]`; what saves is
// the field's hidden JSON input, rewritten here after every edit. Listeners sit on the root
// so rows that arrive in a re-rendered form partial keep working.

const INDEX_PLACEHOLDER = '__index__'

type RowControl = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement

/** `items[3][label]` -> `label`. */
function rowKey (name: string): string {
  const match = /\[([^\]]+)\]$/.exec(name)
  return match?.[1] ?? name
}

function controlValue (el: RowControl): string | readonly string[] {
  if (el instanceof HTMLInputElement && el.type === 'checkbox') return el.checked ? 'true' : 'false'
  if (el instanceof HTMLSelectElement && el.multiple) return [...el.selectedOptions].map(o => o.value)
  return el.value
}

// Later controls win, so a checkbox overrides the hidden "false" its renderer puts first.
// Empty values are left out: an optional number would otherwise be coerced to 0.
function readRow (row: HTMLElement): Record<string, string | readonly string[]> {
  const entry: Record<string, string | readonly string[]> = {}
  for (const el of row.querySelectorAll<RowControl>('input[name], select[name], textarea[name]')) {
    const value = controlValue(el)
    const key = rowKey(el.name)
    if (value === '') delete entry[key]
    else entry[key] = value
  }
  return entry
}

function serialize (container: HTMLElement): void {
  const hidden = container.querySelector<HTMLInputElement>(':scope > input[type="hidden"]')
  if (hidden === null) return
  const rows = container.querySelectorAll<HTMLElement>(':scope > .array-rows > .array-row')
  hidden.value = JSON.stringify([...rows].map(readRow))
}

function nextIndex (container: HTMLElement): number {
  let max = -1
  for (const row of container.querySelectorAll<HTMLElement>(':scope > .array-rows > .array-row')) {
    const n = Number(row.getAttribute('data-array-index'))
    if (Number.isInteger(n) && n > max) max = n
  }
  return max + 1
}

function addRow (container: HTMLElement): void {
  const template = container.querySelector<HTMLTemplateElement>(':scope > template.array-row-template')
  const rowsEl = container.querySelector<HTMLElement>(':scope > .array-rows')
  const blank = template?.content.firstElementChild
  if (rowsEl === null || blank === null || blank === undefined) return
  const index = String(nextIndex(container))
  const row = blank.cloneNode(true) as HTMLElement
  row.setAttribute('data-array-index', index)
  for (const el of row.querySelectorAll<RowControl>('[name]')) {
    el.name = el.name.replace(INDEX_PLACEHOLDER, index)
  }
  rowsEl.appendChild(row)
  serialize(container)
  row.querySelector<HTMLElement>('input:not([type="hidden"]), select, textarea')?.focus()
}

function onClick (e: Event): void {
  const target = e.target instanceof Element ? e.target : null
  const add = target?.closest<HTMLElement>('.array-add')
  if (add) {
    const container = add.closest<HTMLElement>('.array-field')
    if (container) addRow(container)
    return
  }
  const remove = target?.closest<HTMLElement>('.array-remove')
  const row = remove?.closest<HTMLElement>('.array-row')
  const container = row?.closest<HTMLElement>('.array-field')
  if (row && container) {
    row.remove()
    serialize(container)
  }
}

function onEdit (e: Event): void {
  const target = e.target instanceof Element ? e.target : null
  const container = target?.closest('.array-row')?.closest<HTMLElement>('.array-field')
  if (container) serialize(container)
}

/**
 * Wires "+ Add row", Remove and row edits for every array field under `root`.
 * The handlers are module-level functions, so calling this twice adds no second listener.
 */
export function initArrayFields (root: Document | HTMLElement = document): void {
  root.addEventListener('click', onClick)
  root.addEventListener('input', onEdit)
  root.addEventListener('change', onEdit)
}
