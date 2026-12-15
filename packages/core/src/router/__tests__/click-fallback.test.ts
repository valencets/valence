import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { initRouter } from '../push-state.js'
import type { RouterHandle } from '../push-state.js'

// A link click is preventDefault()-ed before the fetch starts. If the
// client-side navigation then fails, the browser must still go where the
// user clicked, or the click does nothing at all.

function htmlResponse (body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'text/html', 'X-Valence-Fragment': '1' } })
}

function clickLink (href: string): void {
  const a = document.createElement('a')
  a.href = href
  document.body.appendChild(a)
  a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
}

describe('link click when client-side navigation fails', () => {
  let handle: RouterHandle | null = null
  let assign: ReturnType<typeof vi.fn>

  beforeEach(() => {
    window.history.replaceState({ url: '/' }, '', '/')
    const main = document.createElement('main')
    main.innerHTML = '<p>Home</p>'
    document.body.appendChild(main)
    assign = vi.fn()
    vi.spyOn(window.location, 'assign').mockImplementation(assign)
  })

  afterEach(() => {
    handle?.destroy()
    handle = null
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('loads the page in full when the server answers with an error', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(htmlResponse('<main>Not here</main>', 404))
    handle = initRouter({}, fetchFn).unwrapOr(null)
    clickLink('/missing?x=1#top')
    await vi.waitFor(() => { expect(assign).toHaveBeenCalledWith('/missing?x=1#top') })
  })

  it('loads the page in full when this page has no container to swap into', async () => {
    document.querySelector('main')?.remove()
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(htmlResponse('<html><head><title>Other</title></head><body><main>Other</main></body></html>'))
    handle = initRouter({}, fetchFn).unwrapOr(null)
    clickLink('/other-layout')
    await vi.waitFor(() => { expect(assign).toHaveBeenCalledWith('/other-layout') })
  })

  it('does not reload when a later click aborted this one', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation((input, init) => {
      if (String(input).includes('/slow')) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')) })
        })
      }
      return Promise.resolve(htmlResponse('<html><head><title>Fast</title></head><body><main><p>Fast</p></main></body></html>'))
    })
    handle = initRouter({}, fetchFn).unwrapOr(null)
    clickLink('/slow')
    clickLink('/fast')
    await vi.waitFor(() => { expect(document.querySelector('main p')?.textContent).toBe('Fast') })
    await new Promise(resolve => { setTimeout(resolve, 20) })
    expect(assign).not.toHaveBeenCalled()
  })

  it('loads the page in full when the response is not a valence fragment', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('<html><body><main>Proxy page</main></body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }))
    handle = initRouter({}, fetchFn).unwrapOr(null)
    clickLink('/behind-proxy')
    await vi.waitFor(() => { expect(assign).toHaveBeenCalledWith('/behind-proxy') })
  })

  it('does not reload a successful navigation', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(htmlResponse('<html><head><title>About</title></head><body><main><p>About</p></main></body></html>'))
    handle = initRouter({}, fetchFn).unwrapOr(null)
    clickLink('/about')
    await vi.waitFor(() => { expect(document.querySelector('main p')?.textContent).toBe('About') })
    expect(assign).not.toHaveBeenCalled()
  })
})

describe('back/forward when client-side navigation fails', () => {
  let handle: RouterHandle | null = null
  let reload: ReturnType<typeof vi.fn>

  beforeEach(() => {
    window.history.replaceState({ url: '/' }, '', '/')
    const main = document.createElement('main')
    main.innerHTML = '<p>Current</p>'
    document.body.appendChild(main)
    reload = vi.fn()
    vi.spyOn(window.location, 'reload').mockImplementation(reload)
  })

  afterEach(() => {
    handle?.destroy()
    handle = null
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  // The URL bar already shows the history entry; a reload loads that page
  // instead of leaving the old content under the new URL.
  it('reloads when the page for the history entry cannot be swapped in', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(htmlResponse('<main>Gone</main>', 410))
    handle = initRouter({}, fetchFn).unwrapOr(null)
    window.dispatchEvent(new PopStateEvent('popstate', { state: { url: '/gone' } }))
    await vi.waitFor(() => { expect(reload).toHaveBeenCalled() })
  })
})
