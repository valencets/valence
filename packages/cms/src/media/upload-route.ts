import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DbPool } from '@valencets/db'
import type { CollectionConfig } from '../schema/collection.js'
import type { CollectionRegistry } from '../schema/registry.js'
import type { LocalApi } from '../api/local-api.js'
import type { DocumentData } from '../db/query-builder.js'
import { parseCookie } from '../auth/cookie.js'
import { validateSession } from '../auth/session.js'
import { getUploadConfig, isUploadEnabled } from './media-config.js'
import { receiveUpload, sendUploadFailure } from './upload-handler.js'
import type { UploadResult } from './upload-handler.js'
import type { StorageAdapter } from './storage-adapter.js'

export interface MediaUploadRouteOptions {
  readonly pool: DbPool
  readonly collections: CollectionRegistry
  readonly api: LocalApi
  readonly uploadDir: string
  readonly storage: StorageAdapter
}

type UploadRouteHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>

function sendJson (res: ServerResponse, status: number, data: object): void {
  const body = JSON.stringify(data)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

async function hasValidSession (req: IncomingMessage, pool: DbPool): Promise<boolean> {
  const sessionId = parseCookie(req.headers.cookie ?? '', 'cms_session')
  if (!sessionId) return false
  const result = await validateSession(sessionId, pool)
  return result.isOk()
}

/** The upload collection a request names in `?collection=`, or the only one there is. */
function pickCollection (req: IncomingMessage, collections: CollectionRegistry): CollectionConfig | string {
  const slug = new URL(req.url ?? '/', 'http://localhost').searchParams.get('collection')
  const uploadCollections = collections.getAll().filter(isUploadEnabled)
  if (slug === null) {
    const only = uploadCollections.length === 1 ? uploadCollections[0] : undefined
    return only ?? 'Name the upload collection with ?collection=<slug>'
  }
  return uploadCollections.find(c => c.slug === slug) ?? `Collection "${slug}" does not take uploads`
}

function documentData (upload: UploadResult): DocumentData {
  return {
    filename: upload.filename,
    mimeType: upload.mimeType,
    filesize: upload.filesize,
    storedPath: upload.storedPath,
    ...(upload.focalX !== undefined && upload.focalY !== undefined ? { focalX: upload.focalX, focalY: upload.focalY } : {}),
    // JSONB column: postgres parses the JSON text on insert.
    ...(upload.sizes ? { sizes: JSON.stringify(upload.sizes) } : {})
  }
}

function removeStoredFiles (storage: StorageAdapter, upload: UploadResult): Promise<void> {
  const names = [upload.storedPath, ...Object.values(upload.sizes ?? {}).map(s => s.filename)]
  // Best effort: the insert error is what the caller needs to see.
  return Promise.all(names.map(name => storage.remove(name).match(() => undefined, () => undefined))).then(() => undefined)
}

/**
 * POST /media/upload: stores the raw request body as a file (name in `X-Filename`), creates
 * the matching document in the upload collection and answers 201 with the upload metadata
 * plus `id` and `collection`. Needs a valid CMS session.
 */
export function createMediaUploadRoute (options: MediaUploadRouteOptions): UploadRouteHandler {
  const { pool, collections, api, uploadDir, storage } = options
  return async (req, res) => {
    if (!(await hasValidSession(req, pool))) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }

    const col = pickCollection(req, collections)
    if (typeof col === 'string') {
      res.setHeader('Connection', 'close')
      sendJson(res, 400, { error: col })
      return
    }

    const uploaded = await receiveUpload(req, { uploadDir, storage, uploadConfig: getUploadConfig(col) ?? undefined })
    if (uploaded.isErr()) {
      sendUploadFailure(res, uploaded.error)
      return
    }

    const created = await api.create({ collection: col.slug, data: documentData(uploaded.value) })
    if (created.isErr()) {
      await removeStoredFiles(storage, uploaded.value)
      sendJson(res, 500, { error: created.error.message })
      return
    }

    sendJson(res, 201, { ...uploaded.value, id: created.value.id, collection: col.slug })
  }
}
