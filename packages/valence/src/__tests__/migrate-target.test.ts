import { describe, it, expect, vi, afterEach } from 'vitest'
import { run } from '../cli.js'

const keys = ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD', 'DB_NAME_DEV'] as const
const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]))

afterEach(() => {
  for (const k of keys) {
    if (saved[k] === undefined) Reflect.deleteProperty(process.env, k)
    else process.env[k] = saved[k]
  }
  vi.restoreAllMocks()
})

describe('valence migrate', () => {
  it('says which database it migrates, since it quietly picks <DB_NAME>_dev', async () => {
    Object.assign(process.env, { DB_HOST: '127.0.0.1', DB_PORT: '1', DB_NAME: 'shop', DB_USER: 'u', DB_PASSWORD: 'p' })
    Reflect.deleteProperty(process.env, 'DB_NAME_DEV')
    const lines: string[] = []
    vi.spyOn(console, 'log').mockImplementation((msg?: string) => { lines.push(String(msg ?? '')) })
    await run(['migrate'])
    expect(lines.join('\n')).toContain('"shop_dev"')
  })
})
