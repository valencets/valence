import type { IncomingMessage, ServerResponse } from 'node:http'

/** Largest Content-Length valence dev and valence start accept on a POST or PATCH before routing. */
export const SERVER_MAX_DECLARED_BODY_BYTES = 10_485_760

/**
 * Answers 413 and returns true when a POST or PATCH declares a body over the
 * server-wide cap. Connection: close because the body is never read, and a
 * kept-alive socket would make Node read and discard all of it.
 */
export function rejectDeclaredOversize (req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method !== 'POST' && req.method !== 'PATCH') return false
  const header = req.headers['content-length']
  if (header === undefined) return false
  const length = parseInt(header, 10)
  if (Number.isNaN(length) || length <= SERVER_MAX_DECLARED_BODY_BYTES) return false
  const body = JSON.stringify({ error: 'Request entity too large' })
  res.writeHead(413, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    Connection: 'close'
  })
  res.end(body)
  return true
}
