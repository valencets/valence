import type { ServerResponse } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { ResultAsync } from '@valencets/resultkit'
import { CmsErrorCode } from '../schema/types.js'
import type { CmsError } from '../schema/types.js'
import type { DocumentData } from '../db/query-builder.js'
import { readStringBody, bodyErrorStatus } from './read-body.js'

export function sendApiJson (res: ServerResponse, data: DocumentData | readonly DocumentData[], statusCode: number = 200): void {
  const body = JSON.stringify(data)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  })
  res.end(body)
}

export function sendErrorJson (res: ServerResponse, message: string, statusCode: number): void {
  const body = JSON.stringify({ error: message })
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  })
  res.end(body)
}

/**
 * Answers a failed body read: 413 for an oversized body, 400 otherwise.
 * Connection: close on 413 because the rest of that body is never read.
 */
export function sendBodyErrorJson (res: ServerResponse, error: CmsError): void {
  const status = bodyErrorStatus(error)
  const body = JSON.stringify({ error: error.message })
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...(status === 413 ? { Connection: 'close' } : {})
  })
  res.end(body)
}

export function safeReadBody (req: IncomingMessage): ResultAsync<string, CmsError> {
  return readStringBody(req)
}

export function safeJsonParse (body: string): ResultAsync<DocumentData, CmsError> {
  return ResultAsync.fromPromise(
    Promise.resolve().then(() => JSON.parse(body) as DocumentData),
    (): CmsError => ({
      code: CmsErrorCode.INVALID_INPUT,
      message: 'Invalid JSON in request body'
    })
  )
}
