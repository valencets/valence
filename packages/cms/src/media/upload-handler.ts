import { ResultAsync, okAsync, ok, err } from '@valencets/resultkit'
import type { Result } from '@valencets/resultkit'
import { CmsErrorCode } from '../schema/types.js'
import type { CmsError } from '../schema/types.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { writeFile } from 'node:fs/promises'
import { join, resolve, basename } from 'node:path'
import { randomBytes } from 'node:crypto'
import { getMimeType } from './media-config.js'
import type { ImageSize, UploadConfig } from './media-config.js'
import type { StorageAdapter } from './storage-adapter.js'
import { processImageSizes } from './image-processor.js'
import type { ProcessedImage } from './image-processor.js'
import { readRawBody, bodyErrorStatus, closeIfTooLarge } from '../api/read-body.js'

const MAX_UPLOAD_BYTES = 10_485_760
const SAFE_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/

const IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/gif'
])

const DANGEROUS_MIMES = new Set([
  'text/html',
  'application/javascript',
  'text/javascript',
  'text/css',
  'application/x-httpd-php',
  'application/xhtml+xml'
])

const DEFAULT_ALLOWED_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
  // SVG is intentionally excluded — SVGs can contain embedded scripts and
  // must not be uploaded by default to prevent stored XSS attacks.
  'application/pdf',
  'video/mp4',
  'video/webm',
  'audio/mpeg',
  'audio/wav',
  'audio/ogg',
  'text/plain',
  'text/csv',
  'application/json',
  'application/zip',
  'application/octet-stream'
])

const MAGIC_BYTES: Record<string, readonly number[]> = {
  'image/jpeg': [0xFF, 0xD8, 0xFF],
  'image/png': [0x89, 0x50, 0x4E, 0x47],
  'image/gif': [0x47, 0x49, 0x46, 0x38]
}

function isImageFile (mimeType: string): boolean {
  return IMAGE_MIMES.has(mimeType)
}

function isMimeAllowed (mimeType: string, uploadConfig: UploadConfig | undefined): boolean {
  if (DANGEROUS_MIMES.has(mimeType)) return false
  const allowlist = uploadConfig?.mimeTypes
    ? new Set(uploadConfig.mimeTypes)
    : DEFAULT_ALLOWED_MIMES
  return allowlist.has(mimeType)
}

function validateMagicBytes (data: Buffer, mimeType: string): boolean {
  if (!IMAGE_MIMES.has(mimeType)) return true

  if (mimeType === 'image/avif') return true

  if (mimeType === 'image/webp') {
    if (data.length < 12) return false
    const riff = data.slice(0, 4).toString('ascii')
    const webp = data.slice(8, 12).toString('ascii')
    return riff === 'RIFF' && webp === 'WEBP'
  }

  const expected = MAGIC_BYTES[mimeType]
  if (!expected) return true
  if (data.length < expected.length) return false
  return expected.every((byte, i) => data[i] === byte)
}

function generateStoredName (originalName: string): string {
  const ext = originalName.split('.').pop() ?? ''
  const prefix = randomBytes(16).toString('hex')
  return ext ? `${prefix}.${ext}` : prefix
}

export interface SizeMetadata {
  readonly filename: string
  readonly width: number
  readonly height: number
  readonly filesize: number
  readonly mimeType: string
}

export interface UploadResult {
  readonly filename: string
  readonly storedPath: string
  readonly mimeType: string
  readonly filesize: number
  readonly focalX?: number | undefined
  readonly focalY?: number | undefined
  readonly sizes?: Record<string, SizeMetadata> | undefined
}

interface ImageProcessingContext {
  readonly storage: StorageAdapter
  readonly imageSizes: readonly ImageSize[]
  readonly formats: readonly string[]
}

function parseFocalPoint (req: IncomingMessage): { x: number; y: number } | undefined {
  const rawX = req.headers['x-focal-x']
  const rawY = req.headers['x-focal-y']
  const xStr = Array.isArray(rawX) ? rawX[0] : rawX
  const yStr = Array.isArray(rawY) ? rawY[0] : rawY
  if (xStr === undefined || yStr === undefined) return undefined
  const x = Number(xStr)
  const y = Number(yStr)
  if (Number.isNaN(x) || Number.isNaN(y)) return undefined
  if (x < 0 || x > 1 || y < 0 || y > 1) return undefined
  return { x, y }
}

function buildSizeMetadata (
  processed: readonly ProcessedImage[],
  originalExt: string
): Record<string, SizeMetadata> {
  const sizes: Record<string, SizeMetadata> = {}
  for (const img of processed) {
    const ext = img.mimeType.split('/').pop() ?? originalExt
    sizes[img.name] = {
      filename: `${img.name}.${ext}`,
      width: img.width,
      height: img.height,
      filesize: img.filesize,
      mimeType: img.mimeType
    }
  }
  return sizes
}

function variantFilename (storedName: string, sizeName: string, ext: string): string {
  const base = storedName.split('.').slice(0, -1).join('.')
  return `${base}-${sizeName}.${ext}`
}

function writeVariants (
  storage: StorageAdapter,
  storedName: string,
  processed: readonly ProcessedImage[]
): ResultAsync<void, CmsError> {
  let chain: ResultAsync<void, CmsError> = okAsync(undefined)
  for (const img of processed) {
    const ext = img.mimeType.split('/').pop() ?? 'bin'
    const name = variantFilename(storedName, img.name, ext)
    chain = chain.andThen(() => storage.write(name, img.buffer).map(() => undefined))
  }
  return chain
}

function sendJson (res: ServerResponse, status: number, data: object): void {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  })
  res.end(body)
}

function sendError (res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error: message }))
}

function getImageProcessingContext (
  storage: StorageAdapter | undefined,
  mimeType: string,
  uploadConfig: UploadConfig | undefined
): ImageProcessingContext | null {
  if (!storage || !isImageFile(mimeType)) return null
  if (!uploadConfig?.imageSizes || uploadConfig.imageSizes.length === 0) return null
  return {
    storage,
    imageSizes: uploadConfig.imageSizes,
    formats: uploadConfig.formats ?? []
  }
}

async function writeMainFile (
  storage: StorageAdapter | undefined,
  resolvedDir: string,
  storedName: string,
  data: Buffer
): Promise<CmsError | null> {
  if (storage) {
    const writeResult = await storage.write(storedName, data)
    return writeResult.isErr() ? writeResult.error : null
  }

  const storedPath = resolve(join(resolvedDir, storedName))
  if (!storedPath.startsWith(resolvedDir)) {
    return { code: CmsErrorCode.FORBIDDEN, message: 'Forbidden' }
  }

  const writeResult = await ResultAsync.fromPromise(
    writeFile(storedPath, data),
    (e: unknown): CmsError => ({
      code: CmsErrorCode.INTERNAL,
      message: e instanceof Error ? e.message : 'File write failed'
    })
  )

  return writeResult.isErr() ? writeResult.error : null
}

function buildUploadResult (
  originalName: string,
  storedName: string,
  mimeType: string,
  filesize: number,
  focalX: number | undefined,
  focalY: number | undefined,
  sizes: Record<string, SizeMetadata> | undefined
): UploadResult {
  return {
    filename: originalName,
    storedPath: storedName,
    mimeType,
    filesize,
    ...(focalX !== undefined && focalY !== undefined ? { focalX, focalY } : {}),
    ...(sizes ? { sizes } : {})
  }
}

export interface UploadFailure {
  readonly status: number
  readonly error: CmsError
}

export interface ReceiveUploadOptions {
  readonly uploadDir: string
  readonly storage?: StorageAdapter | undefined
  readonly uploadConfig?: UploadConfig | undefined
}

function fail (status: number, code: CmsErrorCode, message: string): Result<never, UploadFailure> {
  return err({ status, error: { code, message } })
}

function readFilename (req: IncomingMessage): string {
  const filenameHeader = req.headers['x-filename']
  const rawName = Array.isArray(filenameHeader) ? filenameHeader[0] ?? 'upload' : filenameHeader ?? 'upload'
  return basename(rawName)
}

function readFocalPoint (req: IncomingMessage, mimeType: string, uploadConfig: UploadConfig | undefined): { x: number; y: number } | undefined {
  if (!isImageFile(mimeType) || !uploadConfig?.focalPoint) return undefined
  return parseFocalPoint(req)
}

async function processVariants (
  ctx: ImageProcessingContext,
  data: Buffer,
  storedName: string,
  originalName: string,
  focalPoint: { x: number; y: number } | undefined
): Promise<Result<Record<string, SizeMetadata>, UploadFailure>> {
  const processResult = await processImageSizes(data, ctx.imageSizes, ctx.formats, focalPoint)
  if (processResult.isErr()) return fail(500, processResult.error.code, processResult.error.message)
  const processed = processResult.value
  const variantResult = await writeVariants(ctx.storage, storedName, processed)
  if (variantResult.isErr()) return fail(500, variantResult.error.code, variantResult.error.message)
  return ok(buildSizeMetadata(processed, originalName.split('.').pop() ?? ''))
}

/**
 * Reads, checks and stores one uploaded file: raw body, name in `X-Filename`. Applies the
 * collection's upload config (mime allowlist, maxFileSize, focal point, image sizes).
 */
export async function receiveUpload (req: IncomingMessage, options: ReceiveUploadOptions): Promise<Result<UploadResult, UploadFailure>> {
  const { storage, uploadConfig } = options
  const originalName = readFilename(req)
  if (!SAFE_FILENAME_RE.test(originalName)) return fail(400, CmsErrorCode.INVALID_INPUT, 'Invalid filename')

  const maxBytes = Math.min(uploadConfig?.maxFileSize ?? MAX_UPLOAD_BYTES, MAX_UPLOAD_BYTES)
  const bodyResult = await readRawBody(req, maxBytes)
  if (bodyResult.isErr()) return err({ status: bodyErrorStatus(bodyResult.error), error: bodyResult.error })

  const data = bodyResult.value
  const storedName = generateStoredName(originalName)
  const mimeType = getMimeType(originalName)

  if (!isMimeAllowed(mimeType, uploadConfig)) return fail(400, CmsErrorCode.INVALID_INPUT, `Rejected mime type: ${mimeType}`)
  if (!validateMagicBytes(data, mimeType)) return fail(400, CmsErrorCode.INVALID_INPUT, `File content does not match magic bytes for ${mimeType}`)

  const writeError = await writeMainFile(storage, resolve(options.uploadDir), storedName, data)
  if (writeError) return fail(writeError.code === CmsErrorCode.FORBIDDEN ? 403 : 500, writeError.code, writeError.message)

  const focalPoint = readFocalPoint(req, mimeType, uploadConfig)
  const imageCtx = getImageProcessingContext(storage, mimeType, uploadConfig)
  let sizes: Record<string, SizeMetadata> | undefined
  if (imageCtx) {
    const variants = await processVariants(imageCtx, data, storedName, originalName, focalPoint)
    if (variants.isErr()) return err(variants.error)
    sizes = variants.value
  }

  return ok(buildUploadResult(originalName, storedName, mimeType, data.length, focalPoint?.x, focalPoint?.y, sizes))
}

/** Sends an upload failure as JSON, closing the connection on a 413. */
export function sendUploadFailure (res: ServerResponse, failure: UploadFailure): void {
  closeIfTooLarge(res, failure.error)
  sendError(res, failure.status, failure.error.message)
}

export function createUploadHandler (
  uploadDir: string,
  storage?: StorageAdapter,
  uploadConfig?: UploadConfig
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const result = await receiveUpload(req, { uploadDir, storage, uploadConfig })
    if (result.isErr()) {
      sendUploadFailure(res, result.error)
      return
    }
    sendJson(res, 201, result.value)
  }
}
