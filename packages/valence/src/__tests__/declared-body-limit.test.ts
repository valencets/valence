/**
 * valence dev and valence start turn away any POST or PATCH whose declared
 * Content-Length is over 10 MB before routing. The 413 must close the
 * connection, or Node keeps reading and discarding the oversized body.
 */
import { describe, it, expect } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { rejectDeclaredOversize, SERVER_MAX_DECLARED_BODY_BYTES } from '../declared-body-limit.js'

interface Captured { status: number; headers: { [key: string]: string | number }; body: string }

function req (method: string, length?: number): IncomingMessage {
  const headers: { [key: string]: string } = length === undefined ? {} : { 'content-length': String(length) }
  return { method, headers } as IncomingMessage
}

function res (): { res: ServerResponse; captured: Captured } {
  const captured: Captured = { status: 0, headers: {}, body: '' }
  const r = {
    writeHead (status: number, headers?: { [key: string]: string | number }) {
      captured.status = status
      if (headers) Object.assign(captured.headers, headers)
      return r
    },
    end (body?: string) { captured.body = body ?? '' }
  }
  return { res: r as object as ServerResponse, captured }
}

describe('rejectDeclaredOversize', () => {
  it('caps declared bodies at 10 MB', () => {
    expect(SERVER_MAX_DECLARED_BODY_BYTES).toBe(10_485_760)
  })

  it('answers 413 with Connection: close to a POST declared over the cap', () => {
    const { res: r, captured } = res()
    expect(rejectDeclaredOversize(req('POST', 10_485_761), r)).toBe(true)
    expect(captured.status).toBe(413)
    expect(captured.headers.Connection).toBe('close')
    expect(JSON.parse(captured.body)).toEqual({ error: 'Request entity too large' })
  })

  it('answers 413 to a PATCH declared over the cap', () => {
    const { res: r, captured } = res()
    expect(rejectDeclaredOversize(req('PATCH', 10_485_761), r)).toBe(true)
    expect(captured.status).toBe(413)
  })

  it('lets a body of exactly the cap through', () => {
    const { res: r, captured } = res()
    expect(rejectDeclaredOversize(req('POST', 10_485_760), r)).toBe(false)
    expect(captured.status).toBe(0)
  })

  it('ignores other methods and missing or bad lengths', () => {
    const { res: r, captured } = res()
    expect(rejectDeclaredOversize(req('GET', 99_999_999), r)).toBe(false)
    expect(rejectDeclaredOversize(req('POST'), r)).toBe(false)
    expect(rejectDeclaredOversize({ method: 'POST', headers: { 'content-length': 'x' } } as IncomingMessage, r)).toBe(false)
    expect(captured.status).toBe(0)
  })
})
