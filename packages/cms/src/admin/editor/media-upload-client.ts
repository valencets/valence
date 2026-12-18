import { ResultAsync } from '@valencets/resultkit'

interface UploadAnswer {
  readonly id?: string | undefined
  readonly storedPath?: string | undefined
  readonly error?: string | undefined
}

// The server takes names matching /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/; browsers hand over any name.
function safeFilename (name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[^a-zA-Z0-9]+/, '')
  return cleaned === '' ? 'upload' : cleaned
}

function showText (preview: HTMLElement | null, text: string, isError: boolean): void {
  if (!preview) return
  const span = document.createElement('span')
  if (isError) span.style.color = 'var(--val-color-error)'
  span.textContent = text
  preview.replaceChildren(span)
}

function showImage (preview: HTMLElement | null, storedPath: string): void {
  if (!preview) return
  const img = document.createElement('img')
  img.src = `/media/${encodeURIComponent(storedPath)}`
  img.alt = ''
  preview.replaceChildren(img)
}

async function postFile (fetchFn: typeof fetch, endpoint: string, file: File): Promise<{ readonly ok: boolean, readonly answer: UploadAnswer }> {
  const res = await fetchFn(endpoint, {
    method: 'POST',
    body: file,
    headers: { 'X-Filename': safeFilename(file.name), 'Content-Type': 'application/octet-stream' },
    credentials: 'same-origin'
  })
  const answer = await res.json() as UploadAnswer
  return { ok: res.ok, answer }
}

function wireDropZone (zone: HTMLElement, fetchFn: typeof fetch): void {
  const endpoint = zone.getAttribute('data-upload-endpoint')
  const fileInput = zone.querySelector<HTMLInputElement>('input[type="file"]')
  const hiddenInput = zone.querySelector<HTMLInputElement>('input[type="hidden"]')
  // The preview is rendered next to the drop zone, inside the same field label.
  const preview = zone.parentElement?.querySelector<HTMLElement>('.media-preview') ?? null
  if (!endpoint || !fileInput || !hiddenInput) return
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0]
    if (!file) return
    showText(preview, `Uploading ${file.name}…`, false)
    ResultAsync.fromPromise(postFile(fetchFn, endpoint, file), () => undefined).match(
      ({ ok, answer }) => {
        if (!ok || !answer.id) {
          showText(preview, `Upload failed: ${answer.error ?? 'no document id'}`, true)
          return
        }
        hiddenInput.value = answer.id
        if (file.type.startsWith('image/') && answer.storedPath) showImage(preview, answer.storedPath)
        else showText(preview, file.name, false)
      },
      () => { showText(preview, 'Upload failed', true) }
    )
  })
}

/**
 * Wires every media field's drop zone: the picked file goes to the zone's upload endpoint as
 * the raw request body with its name in `X-Filename`, and the new document's id goes into
 * the field's hidden input.
 */
export function initMediaUploads (root: ParentNode, fetchFn: typeof fetch = (input, init) => fetch(input, init)): void {
  for (const zone of root.querySelectorAll<HTMLElement>('.media-drop-zone')) {
    wireDropZone(zone, fetchFn)
  }
}
