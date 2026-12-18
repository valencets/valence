import { ADMIN_LOAD_ERROR_MESSAGE } from './editor/load-error-message.js'

const ADMIN_CLIENT_SRC = '/admin/_assets/admin-client.js'

// admin-client.js imports @valencets/ui statically, so the bundler puts that
// code in a shared chunk. If the chunk or admin-client.js fails to load, no
// line of the bundle runs and the FOUC CSS keeps the val-* form hidden with no
// hint. The module tag fires `error` when any file of its graph fails to load,
// and module scripts run after parsing, so this inline listener is in place
// first. It is a classic script so it cannot depend on anything that failed.
function loadErrorScript (): string {
  const message = JSON.stringify(ADMIN_LOAD_ERROR_MESSAGE).replaceAll('<', '\\u003c')
  return `(function () {
    var tag = document.querySelector('script[src="${ADMIN_CLIENT_SRC}"]')
    if (!tag) return
    tag.addEventListener('error', function () {
      console.error('[valence admin] admin script failed to load: ' + tag.getAttribute('src') + ' or one of its chunks')
      if (document.querySelector('[data-admin-load-error]')) return
      var alert = document.createElement('div')
      alert.setAttribute('role', 'alert')
      alert.setAttribute('data-admin-load-error', '')
      alert.textContent = ${message}
      var s = alert.style
      s.position = 'fixed'; s.top = '1rem'; s.left = '1rem'; s.right = '1rem'; s.zIndex = '10000'
      s.padding = '0.75rem 1rem'; s.borderRadius = '6px'; s.background = 'oklch(0.64 0.21 25.33)'
      s.color = '#fff'; s.font = '14px/1.4 system-ui, sans-serif'
      document.body.prepend(alert)
    })
  })()`
}

/** The admin-client module tag plus the inline fallback that reports a failed load. */
export function renderAdminClientScripts (nonce: string): string {
  return `<script type="module" src="${ADMIN_CLIENT_SRC}" nonce="${nonce}"></script>
  <script nonce="${nonce}">${loadErrorScript()}</script>`
}
