import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { buildCms } from '../config/cms-config.js'
import { collection } from '../schema/collection.js'
import type { CollectionConfig } from '../schema/collection.js'
import { field } from '../schema/fields.js'
import type { DbPool } from '@valencets/db'
import { mkdirSync, rmSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import sharp from 'sharp'

// #390: the upload route stored the file and nothing else, ignored the collection's upload
// config, and answered with no id, so a media field had nothing it could point at.

const SESSION_ID = '00000000-0000-4000-8000-000000000001'
const SESSION_ROW = { id: SESSION_ID, user_id: 'user-1', expires_at: '2999-01-01T00:00:00Z' }
const PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0])

type Row = Record<string, unknown>
type Step = readonly Row[] | Error

interface RecordingPool {
  readonly pool: DbPool
  readonly statements: () => string[]
  readonly paramsOf: (needle: string) => unknown[]
}

// Each query takes the next step; an Error step makes that query fail.
function recordingPool (steps: readonly Step[]): RecordingPool {
  let i = 0
  const calls: Array<{ sql: string, params: unknown[] }> = []
  const unsafe = vi.fn((sql: string, params: unknown[] = []) => {
    calls.push({ sql, params })
    const step = steps[i] ?? []
    i++
    return step instanceof Error ? Promise.reject(step) : Promise.resolve(step)
  })
  const begin = vi.fn((fn: (tx: unknown) => Promise<unknown>) => fn(Object.assign(vi.fn(), { unsafe, begin: vi.fn() })))
  const sql = Object.assign(vi.fn(), { unsafe, begin })
  return {
    pool: { sql } as unknown as DbPool,
    statements: () => calls.map(c => c.sql),
    paramsOf: (needle: string) => calls.find(c => c.sql.includes(needle))?.params ?? []
  }
}

function uploadReq (url: string, body: Buffer, filename: string): IncomingMessage {
  const readable = Readable.from([body])
  return Object.assign(readable, {
    headers: { 'x-filename': filename, cookie: `cms_session=${SESSION_ID}`, 'content-length': String(body.length) },
    method: 'POST',
    url
  }) as unknown as IncomingMessage
}

interface CapturedResponse {
  status: number
  body: string
  json: () => Record<string, unknown>
}

function captureRes (): { res: ServerResponse, out: CapturedResponse } {
  const out: CapturedResponse = { status: 0, body: '', json: () => JSON.parse(out.body) as Record<string, unknown> }
  const res = {
    writeHead (status: number) { out.status = status; return res },
    setHeader () { return res },
    end (body?: string) { out.body = body ?? '' }
  }
  return { res: res as unknown as ServerResponse, out }
}

const users = collection({ slug: 'users', auth: true, fields: [field.text({ name: 'name' })] })

async function upload (
  collections: readonly CollectionConfig[],
  steps: readonly Step[],
  url: string,
  body: Buffer,
  filename: string,
  uploadDir: string
): Promise<{ out: CapturedResponse, db: RecordingPool }> {
  const db = recordingPool(steps)
  const cms = buildCms({ db: db.pool, secret: 's', uploadDir, collections: [users, ...collections] }).unwrap()
  const route = cms.restRoutes.get('/media/upload')
  const { res, out } = captureRes()
  await route!.POST!(uploadReq(url, body, filename), res, {})
  return { out, db }
}

describe('POST /media/upload creates the media document', () => {
  let dir: string

  beforeEach(() => {
    dir = join(tmpdir(), `valence-media-route-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    mkdirSync(dir, { recursive: true })
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('inserts a row in the upload collection and answers with its id', async () => {
    const media = collection({ slug: 'media', upload: true, fields: [field.text({ name: 'alt' })] })
    const inserted = { id: 'doc-1', filename: 'cat.png', mimeType: 'image/png', filesize: PNG.length, storedPath: 'x.png' }
    const { out, db } = await upload([media], [[SESSION_ROW], [inserted]], '/media/upload', PNG, 'cat.png', dir)

    expect(out.status).toBe(201)
    const body = out.json()
    expect(body.id).toBe('doc-1')
    expect(body.collection).toBe('media')
    expect(body.filename).toBe('cat.png')
    expect(body.mimeType).toBe('image/png')

    const insert = db.statements().find(s => s.startsWith('INSERT INTO "media"'))
    expect(insert).toContain('"filename"')
    expect(insert).toContain('"storedPath"')
    const params = db.paramsOf('INSERT INTO "media"')
    expect(params).toContain('cat.png')
    expect(params).toContain('image/png')
    expect(params).toContain(PNG.length)
    expect(readdirSync(dir)).toHaveLength(1)
    expect(params).toContain(readdirSync(dir)[0])
  })

  it('uses the collection named in ?collection= and its mime allowlist', async () => {
    const media = collection({ slug: 'media', upload: true, fields: [] })
    const docs = collection({ slug: 'docs', upload: { mimeTypes: ['application/pdf'] }, fields: [] })
    const { out, db } = await upload([media, docs], [[SESSION_ROW]], '/media/upload?collection=docs', PNG, 'cat.png', dir)

    expect(out.status).toBe(400)
    expect(out.json().error).toContain('image/png')
    expect(db.statements().some(s => s.startsWith('INSERT'))).toBe(false)
    expect(readdirSync(dir)).toHaveLength(0)
  })

  it('asks for ?collection= when more than one collection takes uploads', async () => {
    const media = collection({ slug: 'media', upload: true, fields: [] })
    const docs = collection({ slug: 'docs', upload: true, fields: [] })
    const { out } = await upload([media, docs], [[SESSION_ROW]], '/media/upload', PNG, 'cat.png', dir)
    expect(out.status).toBe(400)
    expect(out.json().error).toContain('collection')
  })

  it('refuses a collection that does not take uploads', async () => {
    const media = collection({ slug: 'media', upload: true, fields: [] })
    const { out } = await upload([media], [[SESSION_ROW]], '/media/upload?collection=users', PNG, 'cat.png', dir)
    expect(out.status).toBe(400)
  })

  it('answers 413 above the collection maxFileSize', async () => {
    const media = collection({ slug: 'media', upload: { maxFileSize: 8 }, fields: [] })
    const { out } = await upload([media], [[SESSION_ROW]], '/media/upload', PNG, 'cat.png', dir)
    expect(out.status).toBe(413)
    expect(readdirSync(dir)).toHaveLength(0)
  })

  it('writes image size variants and stores their metadata on the document', async () => {
    const jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 0, g: 128, b: 0 } } }).jpeg().toBuffer()
    const media = collection({ slug: 'media', upload: { imageSizes: [{ name: 'thumb', width: 16, height: 16 }] }, fields: [] })
    const { out, db } = await upload([media], [[SESSION_ROW], [{ id: 'doc-2' }]], '/media/upload', jpeg, 'leaf.jpg', dir)

    expect(out.status).toBe(201)
    expect(readdirSync(dir)).toHaveLength(2)
    const insert = db.statements().find(s => s.startsWith('INSERT INTO "media"'))
    expect(insert).toContain('"sizes"')
    expect(JSON.stringify(out.json().sizes)).toContain('"width":16')
  })

  it('removes the stored file when the document cannot be created', async () => {
    const media = collection({ slug: 'media', upload: true, fields: [] })
    const { out } = await upload([media], [[SESSION_ROW], new Error('insert failed')], '/media/upload', PNG, 'cat.png', dir)
    expect(out.status).toBe(500)
    expect(readdirSync(dir)).toHaveLength(0)
  })
})
