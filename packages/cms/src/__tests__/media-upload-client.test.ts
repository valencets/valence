// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderFieldInput } from '../admin/field-renderers.js'
import { field } from '../schema/fields.js'

// #390: the client posted multipart/form-data with no X-Filename, so the server stored the
// whole envelope as "upload", and the hidden input got that name instead of a document id.

interface SentRequest {
  readonly url: string
  readonly init: RequestInit
}

function fakeFetch (status: number, body: object): { readonly fetch: typeof fetch, readonly sent: SentRequest[] } {
  const sent: SentRequest[] = []
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), init: init ?? {} })
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  })
  return { fetch: fn as typeof fetch, sent }
}

function pickFile (file: File): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>('.media-drop-zone input[type="file"]')!
  Object.defineProperty(input, 'files', { value: [file], configurable: true })
  input.dispatchEvent(new Event('change'))
  return input
}

async function settle (): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0))
}

function hiddenValue (): string {
  return document.querySelector<HTMLInputElement>('.media-drop-zone input[type="hidden"]')!.value
}

describe('media upload client', () => {
  beforeEach(() => {
    document.body.innerHTML = `<form class="admin-form">${renderFieldInput(field.media({ name: 'cover', relationTo: 'media' }), '')}</form>`
  })

  it('posts the raw file with its name in X-Filename to the field endpoint', async () => {
    const { initMediaUploads } = await import('../admin/editor/media-upload-client.js')
    const { fetch, sent } = fakeFetch(201, { id: 'doc-1', storedPath: 'abc.png', filename: 'cat.png' })
    initMediaUploads(document, fetch)
    const file = new File([new Uint8Array([0x89, 0x50, 0x4E, 0x47])], 'cat.png', { type: 'image/png' })

    pickFile(file)
    await settle()

    expect(sent).toHaveLength(1)
    expect(sent[0]!.url).toBe('/media/upload?collection=media')
    expect(sent[0]!.init.method).toBe('POST')
    expect(sent[0]!.init.body).toBe(file)
    const headers = new Headers(sent[0]!.init.headers)
    expect(headers.get('X-Filename')).toBe('cat.png')
    expect(headers.get('Content-Type')).toBe('application/octet-stream')
  })

  it('puts the new document id in the field and previews the stored file', async () => {
    const { initMediaUploads } = await import('../admin/editor/media-upload-client.js')
    const { fetch } = fakeFetch(201, { id: 'doc-1', storedPath: 'abc.png', filename: 'cat.png' })
    initMediaUploads(document, fetch)

    pickFile(new File([new Uint8Array([1])], 'cat.png', { type: 'image/png' }))
    await settle()

    expect(hiddenValue()).toBe('doc-1')
    expect(document.querySelector('.media-preview img')?.getAttribute('src')).toBe('/media/abc.png')
  })

  it('keeps the old value and says why when the server refuses the file', async () => {
    document.querySelector<HTMLInputElement>('.media-drop-zone input[type="hidden"]')!.value = 'old-id'
    const { initMediaUploads } = await import('../admin/editor/media-upload-client.js')
    const { fetch } = fakeFetch(400, { error: 'Rejected mime type: text/html' })
    initMediaUploads(document, fetch)

    pickFile(new File(['<p>'], 'page.html', { type: 'text/html' }))
    await settle()

    expect(hiddenValue()).toBe('old-id')
    expect(document.querySelector('.media-preview')?.textContent).toContain('Rejected mime type: text/html')
  })

  it('sends a file name the server accepts when the picked name has spaces', async () => {
    const { initMediaUploads } = await import('../admin/editor/media-upload-client.js')
    const { fetch, sent } = fakeFetch(201, { id: 'doc-2', storedPath: 'x.jpg', filename: 'My-photo-1.jpg' })
    initMediaUploads(document, fetch)

    pickFile(new File([new Uint8Array([1])], 'My photo (1).jpg', { type: 'image/jpeg' }))
    await settle()

    expect(new Headers(sent[0]!.init.headers).get('X-Filename')).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.jpg$/)
  })
})
