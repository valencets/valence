import { ValElement } from '../core/val-element.js'

const AUTOSAVE_STATES = {
  saved: 'Saved',
  unsaved: 'Unsaved changes',
  saving: 'Saving\u2026',
  error: 'Save failed'
} as const

type AutosaveState = keyof typeof AUTOSAVE_STATES

const template = document.createElement('template')
template.innerHTML = `
<style>
  :host { display: inline-block; font-family: var(--val-font-sans); font-size: var(--val-text-sm); }
  .status { transition: color var(--val-duration-fast) var(--val-ease-in-out); }
  :host([data-state="saved"]) .status { color: var(--val-color-success); }
  :host([data-state="unsaved"]) .status { color: var(--val-color-text-muted); }
  :host([data-state="saving"]) .status { color: var(--val-color-text-muted); }
  :host([data-state="error"]) .status { color: var(--val-color-error); }
</style>
<span class="status" role="status" aria-live="polite"></span>
`

function buildFormBody (form: HTMLFormElement, csrfToken: string): string {
  const formData = new FormData(form)
  const params = new URLSearchParams()
  for (const [key, val] of formData.entries()) {
    if (typeof val === 'string') params.append(key, val)
  }
  params.set('_csrf', csrfToken)
  return params.toString()
}

interface AutosaveReply {
  readonly success: boolean
  readonly savedAt?: string | undefined
  readonly error?: string | undefined
  // Fields the server left as stored because they do not validate yet, as "field: reason"
  readonly unsaved?: readonly string[] | undefined
}

function savedText (json: AutosaveReply): string {
  const time = formatTime(json.savedAt ?? new Date().toISOString())
  const unsaved = Array.isArray(json.unsaved) ? json.unsaved.filter((s) => typeof s === 'string') : []
  return unsaved.length > 0 ? `${time}; not saved: ${unsaved.join('; ')}` : time
}

// A refused save keeps the server's reason (409: autosave is off for published
// documents) so the editor learns it before leaving the page. A body that is
// not JSON leaves the plain "Save failed".
function readReply (res: Response): Promise<AutosaveReply> {
  if (res.ok) return res.json() as Promise<AutosaveReply>
  return Promise.resolve()
    .then(() => res.json() as Promise<Partial<AutosaveReply> | null>)
    .then(
      (json): AutosaveReply => ({ success: false, error: typeof json?.error === 'string' ? json.error : undefined }),
      (): AutosaveReply => ({ success: false })
    )
}

function formatTime (isoString: string): string {
  const date = new Date(isoString)
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

// detail is the save time for "saved" and the server's reason for "error".
function statusText (state: AutosaveState, detail: string | undefined): string {
  if (detail === undefined) return AUTOSAVE_STATES[state]
  if (state === 'saved') return `Saved at ${detail}`
  if (state === 'error') return `${AUTOSAVE_STATES.error}: ${detail}`
  return AUTOSAVE_STATES[state]
}

export class ValAutosave extends ValElement {
  static observedAttributes = ['endpoint', 'debounce-ms', 'csrf-token']

  private statusEl: HTMLElement | null = null
  private form: HTMLFormElement | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private currentState: AutosaveState = 'saved'

  protected createTemplate (): HTMLTemplateElement {
    return template
  }

  connectedCallback (): void {
    super.connectedCallback()
    this.statusEl = this.shadowRoot!.querySelector('.status')
    this.form = this.closest('form')
    this.setState('saved')
    this.form?.addEventListener('input', this.handleInput)
  }

  disconnectedCallback (): void {
    super.disconnectedCallback()
    this.form?.removeEventListener('input', this.handleInput)
    if (this.timer !== null) clearTimeout(this.timer)
  }

  get endpoint (): string {
    return this.getAttribute('endpoint') ?? ''
  }

  get debounceMs (): number {
    const raw = this.getAttribute('debounce-ms')
    if (raw === null) return 800
    const n = parseInt(raw, 10)
    return Number.isFinite(n) && n > 0 ? n : 800
  }

  get csrfToken (): string {
    return this.getAttribute('csrf-token') ?? ''
  }

  get state (): AutosaveState {
    return this.currentState
  }

  private setState (state: AutosaveState, detail?: string): void {
    this.currentState = state
    this.setAttribute('data-state', state)
    if (this.statusEl !== null) {
      this.statusEl.textContent = statusText(state, detail)
    }
    this.emitInteraction('state-change', { state })
  }

  private handleInput = (): void => {
    if (this.timer !== null) clearTimeout(this.timer)
    this.setState('unsaved')
    this.timer = setTimeout(() => {
      this.save()
    }, this.debounceMs)
  }

  private save (): void {
    const endpoint = this.endpoint
    const form = this.form
    if (!endpoint || form === null) return
    this.setState('saving')
    const body = buildFormBody(form, this.csrfToken)
    fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body
    }).then(readReply).then((json) => {
      if (!json.success) {
        this.setState('error', typeof json.error === 'string' && json.error !== '' ? json.error : undefined)
        return
      }
      this.setState('saved', savedText(json))
    }, () => {
      this.setState('error')
    })
  }
}
