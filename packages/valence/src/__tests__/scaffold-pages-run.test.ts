// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { writeFile } from 'node:fs/promises'
import { run } from '../cli.js'

// happy-dom needs the real module (default export included); only the
// two calls init makes are replaced.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const writeFile = vi.fn(async () => {})
  const mkdir = vi.fn(async () => undefined)
  return { ...actual, default: { ...actual, writeFile, mkdir }, writeFile, mkdir }
})

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const execSync = vi.fn(() => Buffer.from(''))
  const execFileSync = vi.fn(() => Buffer.from(''))
  return { ...actual, default: { ...actual, execSync, execFileSync }, execSync, execFileSync }
})

function written (suffix: string): string {
  const call = vi.mocked(writeFile).mock.calls.find(c => String(c[0]).endsWith(suffix))
  return String(call?.[1] ?? '')
}

// What GET /api/posts actually returns: a paginated envelope with
// snake_case system columns.
const LIST_RESPONSE = {
  docs: [{ id: 'abc', title: 'Welcome to Valence', created_at: '2026-12-01T10:00:00.000Z', publishedAt: null }],
  totalDocs: 1,
  page: 1,
  totalPages: 1,
  limit: 10,
  hasNextPage: false,
  hasPrevPage: false
}

const INLINE_SCRIPT = /<script(?![^>]*\bsrc=)[^>]*>/

async function runPageScript (html: string, script: string, body: unknown): Promise<void> {
  // The page's <script src> is run by hand below; happy-dom must not fetch it.
  // A template's content is inert, so scripts are dropped there before the body
  // reaches the document; a regex over the markup would miss forms like </script >.
  const template = document.createElement('template')
  template.innerHTML = html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>'))
  for (const el of Array.from(template.content.querySelectorAll('script'))) el.remove()
  document.body.replaceChildren(template.content)
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => body })))
  // Module scripts allow top-level await; an async function body does too.
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (code: string) => () => Promise<void>
  await new AsyncFunction(script)()
}

describe('scaffolded pages under the default CSP (#386)', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    await run(['init', 'csp-app', '-y', '--no-install', '--no-db', '--no-migrate', '--no-git'])
  })

  afterEach(() => { vi.unstubAllGlobals() })

  it('ship no inline scripts, which script-src \'self\' blocks', () => {
    for (const page of ['pages/home/ui/index.html', 'pages/posts/ui/index.html', 'pages/posts/ui/detail.html']) {
      const html = written(page)
      expect(html).toContain('<!DOCTYPE html>')
      expect(html).not.toMatch(INLINE_SCRIPT)
    }
  })

  it('load their scripts from public/js, which the server serves', () => {
    expect(written('pages/home/ui/index.html')).toContain('src="/js/home.js"')
    expect(written('pages/posts/ui/index.html')).toContain('src="/js/posts-list.js"')
    expect(written('pages/posts/ui/detail.html')).toContain('src="/js/posts-detail.js"')
    expect(written('public/js/home.js')).toContain('/api/posts')
    expect(written('public/js/posts-list.js')).toContain('/api/posts')
    expect(written('public/js/posts-detail.js')).toContain('/api/posts/')
  })

  it('home page lists posts from the paginated response', async () => {
    await runPageScript(written('pages/home/ui/index.html'), written('public/js/home.js'), LIST_RESPONSE)
    const items = document.querySelectorAll('#posts-list li')
    expect(items).toHaveLength(1)
    expect(items[0]!.textContent).toContain('Welcome to Valence')
    expect(items[0]!.querySelector('a')!.getAttribute('href')).toBe('/posts/abc')
    expect(items[0]!.querySelector('time')!.textContent).not.toBe('')
  })

  it('list page lists posts with their created_at date', async () => {
    await runPageScript(written('pages/posts/ui/index.html'), written('public/js/posts-list.js'), LIST_RESPONSE)
    const links = document.querySelectorAll('#list a')
    expect(links).toHaveLength(1)
    expect(links[0]!.querySelector('time')!.textContent).not.toBe('')
    expect((document.getElementById('empty') as HTMLElement).hidden).toBe(true)
  })

  it('detail page shows the created_at date', async () => {
    window.history.pushState({}, '', '/posts/abc')
    await runPageScript(written('pages/posts/ui/detail.html'), written('public/js/posts-detail.js'), LIST_RESPONSE.docs[0])
    expect(document.querySelector('h1')!.textContent).toBe('Welcome to Valence')
    expect(document.querySelector('.meta')!.textContent).not.toBe('')
  })
})

describe('scaffolded posts collection', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('lets anonymous visitors read published posts, so the public pages are not a 401', async () => {
    await run(['init', 'access-app', '-y', '--no-install', '--no-db', '--no-migrate', '--no-git'])
    const config = written('valence.config.ts')
    expect(config).toContain('access: {')
    expect(config).toMatch(/read: \(\) => \(\{ and: \[\{ field: 'published', operator: 'equals', value: true \}\] \}\)/)
  })
})
