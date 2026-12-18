// Listeners for the admin list view. The admin CSP allows scripts by nonce only, which
// does not cover inline on* attributes, so every control is wired here instead.

export interface ListControlsEnv {
  /** Loads a new list URL; tests pass a spy. */
  readonly navigate: (url: string) => void
  /** The current query string, `?a=b` or ''. */
  readonly search: string
}

function defaultEnv (): ListControlsEnv {
  return {
    navigate: (url) => { window.location.assign(url) },
    search: window.location.search
  }
}

function wireAutosubmit (root: ParentNode): void {
  for (const select of root.querySelectorAll<HTMLSelectElement>('select[data-autosubmit]')) {
    select.addEventListener('change', () => { select.form?.requestSubmit() })
  }
}

function wireLocaleSelector (root: ParentNode, env: ListControlsEnv): void {
  for (const select of root.querySelectorAll<HTMLSelectElement>('select.locale-selector')) {
    select.addEventListener('change', () => {
      const params = new URLSearchParams(env.search)
      params.set('locale', select.value)
      env.navigate(`?${params.toString()}`)
    })
  }
}

function syncSelectAll (all: HTMLInputElement, rows: readonly HTMLInputElement[]): void {
  const checked = rows.filter(cb => cb.checked).length
  all.checked = rows.length > 0 && checked === rows.length
  all.indeterminate = checked > 0 && checked < rows.length
}

function wireSelectAll (root: ParentNode): void {
  for (const all of root.querySelectorAll<HTMLInputElement>('.bulk-select-all')) {
    const table = all.closest('table')
    if (table === null) continue
    const rows = [...table.querySelectorAll<HTMLInputElement>('.bulk-row-check')]
    all.addEventListener('change', () => {
      // Read once: each row's change event below re-syncs the select-all box
      const target = all.checked
      for (const cb of rows) {
        if (cb.checked === target) continue
        cb.checked = target
        // val-bulk-bar counts selected rows from change events
        cb.dispatchEvent(new Event('change', { bubbles: true }))
      }
      syncSelectAll(all, rows)
    })
    for (const cb of rows) {
      cb.addEventListener('change', () => syncSelectAll(all, rows))
    }
  }
}

/** Wires the list view's filter selects, locale selector and select-all checkbox. */
export function initListControls (root: ParentNode = document, env: ListControlsEnv = defaultEnv()): void {
  wireAutosubmit(root)
  wireLocaleSelector(root, env)
  wireSelectAll(root)
}
