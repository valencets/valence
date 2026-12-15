import { ResultAsync } from '@valencets/resultkit'
import { themeManager, ThemeMode, createTokenSheet } from '@valencets/ui'
import overrideCss from '../styles/km-overrides.css'
import { initBlocksFields } from './blocks-client.js'
import { initMediaUploads } from './media-upload-client.js'
import { initListControls } from './list-controls-client.js'
import { initArrayFields } from './array-field-client.js'
import { loadUiComponents } from './ui-loader-client.js'

// Kinetic Monolith: set dark theme + overrides BEFORE registering components
// so elements adopt the correct sheet on first connect
themeManager.setTheme(ThemeMode.Dark)
themeManager.applyOverrides(createTokenSheet(overrideCss))

// Lazy-load component registration — FOUC CSS hides :not(:defined) until upgrade,
// so a failure is logged and shown instead of leaving blank forms
loadUiComponents(() => import('@valencets/ui'), document)

// Lazy-load Tiptap only when richtext editors exist on the page
async function loadAndInitEditors (): Promise<void> {
  const { initAllEditors } = await import('./tiptap-entry.js')
  initAllEditors()
}

// Script is type="module" so DOM is ready — no need for DOMContentLoaded
if (document.querySelector('.richtext-editor')) {
  ResultAsync.fromPromise(loadAndInitEditors(), () => undefined)
}
initBlocksFields()
initArrayFields(document)

// Login form reactive bindings — lazy-load to keep first-flight bundle small
const loginForm = document.querySelector<HTMLFormElement>('form[action="/admin/login"]')
if (loginForm) {
  ResultAsync.fromPromise(import('./login-reactive.js').then(({ initLoginForm }) => initLoginForm(loginForm)), () => undefined)
}

// Wire up conditional field partial re-render (htmx-compatible data attributes)
const conditionalForm = document.querySelector<HTMLFormElement>('form[hx-post][hx-trigger][hx-target]')
if (conditionalForm) {
  const postUrl = conditionalForm.getAttribute('hx-post')
  const targetSelector = conditionalForm.getAttribute('hx-target')
  if (postUrl && targetSelector) {
    const target = document.querySelector(targetSelector)
    const handleConditionalChange = (): Promise<void> => {
      const formData = new FormData(conditionalForm)
      const params = new URLSearchParams()
      for (const [key, val] of formData.entries()) {
        if (typeof val === 'string') params.append(key, val)
      }
      const run = async (): Promise<void> => {
        const res = await fetch(postUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString()
        })
        if (res.ok && target) {
          const html = await res.text()
          target.innerHTML = html // Server-rendered, escaped via escapeHtml()
          if (target.querySelector('.richtext-editor')) {
            await loadAndInitEditors()
          }
        }
      }
      // Fetch failures are ignored — never rejects, so callers can fire-and-forget
      return ResultAsync.fromPromise(run(), () => undefined).match(() => undefined, () => undefined)
    }
    conditionalForm.addEventListener('change', (e) => {
      const el = e.target as Element | null
      if (el?.closest('.condition-trigger')) {
        handleConditionalChange()
      }
    })
  }
}

// Wire up media upload fields
initMediaUploads(document)

// Filter selects, locale selector and select all on list pages
initListControls(document)
