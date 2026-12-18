import { describe, it, expect, vi, beforeEach } from 'vitest'
import { writeFile } from 'node:fs/promises'
import { run } from '../cli.js'

vi.mock('node:fs/promises', () => ({
  writeFile: vi.fn(async () => {}),
  mkdir: vi.fn(async () => undefined)
}))

vi.mock('node:child_process', () => ({
  execSync: vi.fn(() => Buffer.from('')),
  execFileSync: vi.fn(() => Buffer.from(''))
}))

const mockedWriteFile = vi.mocked(writeFile)

function writtenPackageScripts (): { [name: string]: string } {
  const call = mockedWriteFile.mock.calls.find(c => String(c[0]).endsWith('package.json'))
  const parsed = JSON.parse(String(call?.[1] ?? '{}')) as { scripts?: { [name: string]: string } }
  return parsed.scripts ?? {}
}

describe('init package.json scripts (#385)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('start runs the production server through the CLI, not an unbuilt dist/server.js', async () => {
    await run(['init', 'test-start-script', '-y'])
    expect(writtenPackageScripts().start).toBe('valence start')
  })
})
