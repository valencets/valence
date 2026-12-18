import { describe, it, expect } from 'vitest'
import { EventEmitter } from 'node:events'
import { collectAdminAnswers, insertAdminUser } from '../user-create.js'
import type { DbPool } from '@valencets/db'

function pipedInput (lines: readonly string[]): EventEmitter {
  const input = new EventEmitter()
  queueMicrotask(() => {
    for (const line of lines) input.emit('line', line)
    input.emit('close')
  })
  return input
}

describe('collectAdminAnswers', () => {
  it('reads email, password and name from piped stdin, one per line', async () => {
    const prompts: string[] = []
    const answers = await collectAdminAnswers(pipedInput(['ada@example.com', 's3cret-pass', 'Ada']), (p) => { prompts.push(p) }, () => {})
    expect(answers).toEqual({ email: 'ada@example.com', password: 's3cret-pass', name: 'Ada' })
    expect(prompts.some(p => p.includes('Password'))).toBe(true)
  })

  it('mutes echo only while the password is typed', async () => {
    const events: string[] = []
    await collectAdminAnswers(pipedInput(['a@b.c', 'pw-long-enough', 'A']), (p) => { events.push(`prompt:${p.trim()}`) }, (muted) => { events.push(`muted:${String(muted)}`) })
    const passwordPrompt = events.findIndex(e => e.startsWith('prompt:Password'))
    expect(events[passwordPrompt + 1]).toBe('muted:true')
    expect(events.indexOf('muted:false')).toBeGreaterThan(passwordPrompt)
    expect(events.indexOf('muted:false')).toBeLessThan(events.findIndex(e => e.startsWith('prompt:Name')))
  })

  it('never shows a password default in the prompt', async () => {
    const prompts: string[] = []
    await collectAdminAnswers(pipedInput(['a@b.c', 'x', 'A']), (p) => { prompts.push(p) }, () => {})
    const passwordPrompt = prompts.find(p => p.includes('Password')) ?? ''
    expect(passwordPrompt).not.toContain('()')
  })
})

describe('insertAdminUser', () => {
  it('reports a failed insert instead of claiming the user was created', async () => {
    const pool = {
      sql: Object.assign(
        async () => { throw Object.assign(new Error('relation "users" does not exist'), { code: '42P01' }) },
        { unsafe: async () => [] }
      )
    } as unknown as DbPool
    const result = await insertAdminUser(pool, { email: 'a@b.c', passwordHash: 'h', name: 'A' })
    expect(result.isErr()).toBe(true)
    expect(result.isErr() && result.error.message).toContain('relation "users" does not exist')
  })

  it('succeeds when the row goes in', async () => {
    const pool = { sql: Object.assign(async () => [], { unsafe: async () => [] }) } as unknown as DbPool
    const result = await insertAdminUser(pool, { email: 'a@b.c', passwordHash: 'h', name: 'A' })
    expect(result.isOk()).toBe(true)
  })
})
