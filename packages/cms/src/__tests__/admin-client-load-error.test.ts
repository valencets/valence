// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderLoginPage } from '../admin/login-view.js'
import { renderAdminLayout } from '../admin/layout.js'

// admin-client.js imports @valencets/ui statically, so the bundler puts the ui
// code in a shared chunk. When that chunk (or admin-client.js itself) fails to
// load, none of admin-client.js runs and it cannot report anything: the page
// stays blank because the FOUC CSS hides the unregistered val-* elements. An
// inline script beside the module tag listens for the tag's error event.

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

function inlineScripts (html: string): string[] {
  return [...html.matchAll(/<script nonce="([^"]*)">([\s\S]*?)<\/script>/g)].map(m => m[2] ?? '')
}

function loadErrorScript (html: string): string {
  return inlineScripts(html).find(s => s.includes('admin-client.js')) ?? ''
}

function runInPage (script: string): HTMLScriptElement {
  document.body.innerHTML = '<form><val-input name="email"></val-input></form>'
  const tag = document.createElement('script')
  tag.setAttribute('type', 'text/plain')
  tag.setAttribute('src', '/admin/_assets/admin-client.js')
  document.body.append(tag)
  // eslint-disable-next-line no-new-func -- runs the page's own inline script in happy-dom
  new Function(script)()
  return tag
}

describe('admin-client.js load failure', () => {
  it('the login page carries a nonce-tagged handler for the admin script', () => {
    const html = renderLoginPage({ csrfToken: 't' })
    expect(html).toMatch(/<script nonce="__CSP_NONCE__">[\s\S]*admin-client\.js/)
  })

  it('the admin layout carries the handler with the page nonce', () => {
    const html = renderAdminLayout({ title: 'T', content: '', collections: [], nonce: 'abc' })
    expect(html).toMatch(/<script nonce="abc">[\s\S]*admin-client\.js/)
  })

  it('shows one alert and logs when the admin script fails to load', () => {
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')) })
    const tag = runInPage(loadErrorScript(renderLoginPage({ csrfToken: 't' })))

    tag.dispatchEvent(new Event('error'))
    tag.dispatchEvent(new Event('error'))

    const alerts = document.querySelectorAll('[data-admin-load-error]')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]?.getAttribute('role')).toBe('alert')
    expect(alerts[0]?.textContent).toContain('could not load')
    expect(errors.join('\n')).toContain('admin script failed to load')
  })

  it('stays quiet when the admin script loads', () => {
    const tag = runInPage(loadErrorScript(renderLoginPage({ csrfToken: 't' })))

    tag.dispatchEvent(new Event('load'))

    expect(document.querySelector('[data-admin-load-error]')).toBeNull()
  })
})
