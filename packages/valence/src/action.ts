import { ResultAsync, ok, err } from '@valencets/resultkit'
import type { Result } from '@valencets/resultkit'
import type { IncomingMessage } from 'node:http'
import type { ActionContext, ActionResult } from './define-config.js'

export interface ActionError {
  readonly code: 'ACTION_FAILED'
  readonly message: string
}

// Form posts are URL-encoded fields; 1 MB is far above an honest form and
// matches the cms REST body cap.
export const DEFAULT_ACTION_MAX_BODY_BYTES = 1_048_576

export const RequestBodyErrorCode = Object.freeze({
  TOO_LARGE: 'TOO_LARGE',
  STREAM_ERROR: 'STREAM_ERROR'
} as const)

export type RequestBodyErrorCode = typeof RequestBodyErrorCode[keyof typeof RequestBodyErrorCode]

export interface RequestBodyError {
  readonly code: RequestBodyErrorCode
  readonly message: string
}

export function executeAction (
  action: (ctx: ActionContext) => Promise<ActionResult>,
  ctx: ActionContext
): ResultAsync<ActionResult, ActionError> {
  return ResultAsync.fromPromise(
    action(ctx),
    (reason): ActionError => {
      const message = reason instanceof Error
        ? reason.message
        : 'Action execution failed'
      return { code: 'ACTION_FAILED', message }
    }
  )
}

function declaredLength (req: IncomingMessage): number {
  const header = req.headers?.['content-length']
  if (typeof header !== 'string') return 0
  const length = Number.parseInt(header, 10)
  return Number.isNaN(length) ? 0 : length
}

function tooLarge (maxBytes: number): RequestBodyError {
  return { code: RequestBodyErrorCode.TOO_LARGE, message: `Request body exceeds ${maxBytes} bytes` }
}

/**
 * Buffers a request body up to maxBytes. Always settles: on end, on the cap,
 * on a stream error, and when the client goes away before the body ends.
 */
export function readActionBody (
  req: IncomingMessage,
  maxBytes: number = DEFAULT_ACTION_MAX_BODY_BYTES
): Promise<Result<string, RequestBodyError>> {
  if (declaredLength(req) > maxBytes) return Promise.resolve(err(tooLarge(maxBytes)))

  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let received = 0
    let settled = false

    const settle = (result: Result<string, RequestBodyError>): void => {
      if (settled) return
      settled = true
      req.removeListener?.('data', onData)
      resolve(result)
    }
    const streamError = (message: string): void => {
      settle(err({ code: RequestBodyErrorCode.STREAM_ERROR, message }))
    }

    function onData (chunk: Buffer): void {
      received += chunk.length
      if (received > maxBytes) {
        settle(err(tooLarge(maxBytes)))
        return
      }
      chunks.push(chunk)
    }

    // A destroyed request emits nothing more; listeners attached now would wait forever.
    if (req.destroyed) {
      streamError('Request closed before the body was read')
      return
    }

    req.on('data', onData)
    req.on('end', () => { settle(ok(Buffer.concat(chunks).toString('utf-8'))) })
    req.on('error', (e: Error) => { streamError(e.message) })
    req.on('aborted', () => { streamError('Request aborted') })
    // 'close' after 'end' is a no-op; before 'end' it means the body never finished.
    req.on('close', () => { streamError('Request closed before the body ended') })
  })
}

/**
 * Promise form of readActionBody for apps that already call it. Rejects on a
 * body over maxBytes, a stream error, or a dropped connection.
 */
export async function readRequestBody (
  req: IncomingMessage,
  maxBytes: number = DEFAULT_ACTION_MAX_BODY_BYTES
): Promise<string> {
  const result = await readActionBody(req, maxBytes)
  if (result.isErr()) return Promise.reject(new Error(result.error.message))
  return result.value
}
