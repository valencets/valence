import type { IncomingMessage, ServerResponse } from 'node:http'
import { ResultAsync, ok, err, errAsync } from '@valencets/resultkit'
import type { Result } from '@valencets/resultkit'
import { CmsErrorCode } from '../schema/types.js'
import type { CmsError } from '../schema/types.js'

const MAX_BODY_BYTES = 1_048_576

function declaredLength (req: IncomingMessage): number {
  const header = req.headers?.['content-length']
  if (typeof header !== 'string') return 0
  const length = Number.parseInt(header, 10)
  return Number.isNaN(length) ? 0 : length
}

function tooLarge (maxBytes: number): CmsError {
  return { code: CmsErrorCode.PAYLOAD_TOO_LARGE, message: `Body exceeds ${maxBytes} bytes` }
}

// Same settle rules as valence's readActionBody: a promise that never settles
// leaks the request, and one that rejects inside a request callback is an
// unhandled rejection.
function bufferBody (req: IncomingMessage, maxBytes: number): Promise<Result<Buffer, CmsError>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let received = 0
    let settled = false

    const settle = (result: Result<Buffer, CmsError>): void => {
      if (settled) return
      settled = true
      req.removeListener?.('data', onData)
      resolve(result)
    }
    const streamError = (message: string): void => {
      settle(err({ code: CmsErrorCode.INVALID_INPUT, message }))
    }

    function onData (chunk: Buffer): void {
      received += chunk.length
      if (received > maxBytes) {
        settle(err(tooLarge(maxBytes)))
        return
      }
      chunks.push(chunk)
    }

    // A destroyed request emits nothing more, so listeners attached now would
    // wait forever. Routes await a session or database check before reading.
    if (req.destroyed) {
      streamError('Request closed before the body was read')
      return
    }

    req.on('data', onData)
    req.on('end', () => { settle(ok(Buffer.concat(chunks))) })
    req.on('error', (e: Error) => { streamError(e.message) })
    req.on('aborted', () => { streamError('Request aborted') })
    // 'close' after 'end' is a no-op; before 'end' it means the body never finished.
    req.on('close', () => { streamError('Request closed before the body ended') })
  })
}

/**
 * Buffers a request body up to maxBytes. A body over the cap (declared or
 * streamed) fails with PAYLOAD_TOO_LARGE; a stream error or a client that
 * goes away first (also before the read began) fails with INVALID_INPUT.
 * Always settles.
 */
export function readRawBody (req: IncomingMessage, maxBytes: number = MAX_BODY_BYTES): ResultAsync<Buffer, CmsError> {
  if (declaredLength(req) > maxBytes) return errAsync(tooLarge(maxBytes))
  // bufferBody never rejects; its Result carries every failure.
  return ResultAsync.fromSafePromise<Result<Buffer, CmsError>, CmsError>(bufferBody(req, maxBytes))
    .andThen((result) => result)
}

export function readStringBody (req: IncomingMessage, maxBytes: number = MAX_BODY_BYTES): ResultAsync<string, CmsError> {
  return readRawBody(req, maxBytes).map(buf => buf.toString('utf-8'))
}

/** HTTP status for a failed body read: 413 when it was too large, else 400. */
export function bodyErrorStatus (error: CmsError): number {
  return error.code === CmsErrorCode.PAYLOAD_TOO_LARGE ? 413 : 400
}

/**
 * Sets Connection: close when the body was too large, so Node stops reading
 * and discarding the rest of it after the 413. Call before writeHead.
 */
export function closeIfTooLarge (res: ServerResponse, error: CmsError): void {
  if (error.code === CmsErrorCode.PAYLOAD_TOO_LARGE) res.setHeader('Connection', 'close')
}
