import { ResultAsync } from '@valencets/resultkit'

interface UiModule {
  readonly registerAll: () => void
}

const MESSAGE = 'The admin interface could not load. Please reload the page; if this keeps happening, check the browser console.'

// The admin hides its val-* elements until they are registered (FOUC CSS), so
// a failed load would otherwise leave blank forms and no hint of what broke.
function showLoadError (doc: Document): void {
  if (doc.querySelector('[data-admin-load-error]')) return
  const alert = doc.createElement('div')
  alert.setAttribute('role', 'alert')
  alert.setAttribute('data-admin-load-error', '')
  alert.textContent = MESSAGE
  // Styled here rather than by class: the deferred stylesheet that holds the
  // toast styles may be part of what failed to load.
  Object.assign(alert.style, {
    position: 'fixed',
    top: '1rem',
    left: '1rem',
    right: '1rem',
    zIndex: '10000',
    padding: '0.75rem 1rem',
    borderRadius: '6px',
    background: 'oklch(0.64 0.21 25.33)',
    color: '#fff',
    font: '14px/1.4 system-ui, sans-serif'
  })
  doc.body.prepend(alert)
}

function errorMessage (e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** Load and register @valencets/ui; on failure, log it and tell the user. */
export function loadUiComponents (load: () => Promise<UiModule>, doc: Document): ResultAsync<void, string> {
  return ResultAsync.fromPromise(load().then(({ registerAll }) => registerAll()), errorMessage)
    .mapErr((message) => {
      console.error(`[valence admin] UI components failed to load: ${message}`)
      showLoadError(doc)
      return message
    })
}
