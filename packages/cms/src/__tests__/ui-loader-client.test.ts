// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { loadUiComponents } from '../admin/editor/ui-loader-client.js'

// The admin hides val-input, val-button and friends until @valencets/ui
// registers them. When that import failed, the error was dropped: the login
// form stayed invisible and nothing told the user or the console why.

beforeEach(() => {
  document.body.innerHTML = '<form><val-input name="email"></val-input></form>'
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('loadUiComponents()', () => {
  it('registers the components when the import works', async () => {
    const registerAll = vi.fn()
    const result = await loadUiComponents(() => Promise.resolve({ registerAll }), document)

    expect(result.isOk()).toBe(true)
    expect(registerAll).toHaveBeenCalledOnce()
    expect(document.querySelector('[role="alert"]')).toBeNull()
  })

  it('shows a message and logs the error when the import fails', async () => {
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')) })
    const result = await loadUiComponents(() => Promise.reject(new Error('Failed to fetch dynamically imported module')), document)

    expect(result.isErr()).toBe(true)
    const alert = document.querySelector('[role="alert"]')
    expect(alert).not.toBeNull()
    expect(alert?.textContent).toContain('reload')
    expect(errors.join('\n')).toContain('Failed to fetch dynamically imported module')
  })

  it('shows the message when registering the components throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const registerAll = (): void => { throw new Error('bad component') }
    const result = await loadUiComponents(() => Promise.resolve({ registerAll }), document)

    expect(result.isErr()).toBe(true)
    expect(document.querySelector('[role="alert"]')).not.toBeNull()
  })

  it('shows the message once when loading fails twice', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const fail = (): Promise<{ registerAll: () => void }> => Promise.reject(new Error('offline'))
    await loadUiComponents(fail, document)
    await loadUiComponents(fail, document)

    expect(document.querySelectorAll('[data-admin-load-error]')).toHaveLength(1)
  })
})
