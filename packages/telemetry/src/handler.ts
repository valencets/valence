import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DbPool } from '@valencets/db'
import { validateBeaconPayload } from './beacon-validation.js'
import { ingestBeacon } from './ingestion.js'

// Beacons carry at most MAX_BEACON_EVENTS small events; 64 KB is far above
// any honest payload and matches core's body-limit default for beacons.
export const DEFAULT_BEACON_MAX_BYTES = 65_536

export interface IngestionHandlerConfig {
  readonly pool: DbPool
  /** Largest accepted request body in bytes; larger bodies get 413. Defaults to 64 KB. */
  readonly maxBodyBytes?: number
}

type BodyReadOutcome =
  | { readonly kind: 'ok'; readonly body: string }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'failed' }

export function createIngestionHandler (
  config: IngestionHandlerConfig
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const { pool } = config
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_BEACON_MAX_BYTES

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // Respect Do Not Track header — silently accept but skip storage
    if (req.headers['dnt'] === '1') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, ingested: 0 }))
      return
    }

    if (declaredLength(req) > maxBodyBytes) {
      sendTooLarge(res)
      return
    }

    const read = await readRequestBody(req, maxBodyBytes)
    if (read.kind === 'too_large') {
      sendTooLarge(res)
      return
    }
    // A broken stream is still a client problem: silent accept, like bad data.
    const body = read.kind === 'ok' ? read.body : ''

    const validated = validateBeaconPayload(body)
    if (validated.isErr()) {
      // Silent accept: always return 200 to prevent client retries.
      // Bad data goes to audit, not to error responses.
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, ingested: 0 }))
      return
    }

    const events = validated.value
    if (events.length === 0) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, ingested: 0 }))
      return
    }

    const result = await ingestBeacon(pool, events)
    result.match(
      (ingestResult) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, ingested: ingestResult.eventsInserted }))
      },
      () => {
        // Silent accept on DB errors too.
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, ingested: 0 }))
      }
    )
  }
}

function declaredLength (req: IncomingMessage): number {
  const header = req.headers['content-length']
  if (typeof header !== 'string') return 0
  const length = Number.parseInt(header, 10)
  return Number.isNaN(length) ? 0 : length
}

// 413 is the one non-200 answer: an oversized body is not a retryable
// client glitch, and reading it would let one request hold unbounded memory.
function sendTooLarge (res: ServerResponse): void {
  const body = JSON.stringify({ error: 'Request entity too large' })
  res.writeHead(413, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    Connection: 'close'
  })
  res.end(body)
}

function readRequestBody (req: IncomingMessage, maxBytes: number): Promise<BodyReadOutcome> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let received = 0
    let settled = false

    const settle = (outcome: BodyReadOutcome): void => {
      if (settled) return
      settled = true
      req.removeListener?.('data', onData)
      resolve(outcome)
    }

    function onData (chunk: Buffer): void {
      if (settled) return
      received += chunk.length
      if (received > maxBytes) {
        settle({ kind: 'too_large' })
        return
      }
      chunks.push(chunk)
    }

    req.on('data', onData)
    req.on('end', () => { settle({ kind: 'ok', body: Buffer.concat(chunks).toString() }) })
    req.on('error', () => { settle({ kind: 'failed' }) })
    req.on('aborted', () => { settle({ kind: 'failed' }) })
  })
}
