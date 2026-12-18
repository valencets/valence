import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { writeFile, mkdir } from 'node:fs/promises'
import { execSync, execFileSync } from 'node:child_process'
import { run } from '../cli.js'

vi.mock('node:fs/promises', () => ({
  writeFile: vi.fn(async () => {}),
  mkdir: vi.fn(async () => undefined)
}))

vi.mock('node:child_process', () => ({
  execSync: vi.fn(() => Buffer.from('')),
  execFileSync: vi.fn(() => Buffer.from(''))
}))

function captureLogs (): { lines: string[], restore: () => void } {
  const lines: string[] = []
  const spy = vi.spyOn(console, 'log').mockImplementation((msg?: string) => { lines.push(String(msg ?? '')) })
  return { lines, restore: () => { spy.mockRestore() } }
}

describe('per-command --help', () => {
  beforeEach(() => { vi.clearAllMocks() })
  afterEach(() => { vi.restoreAllMocks() })

  it('init --help prints the init flags and scaffolds nothing', async () => {
    const out = captureLogs()
    await run(['init', '--help'])
    out.restore()
    const text = out.lines.join('\n')
    expect(text).toContain('valence init')
    expect(text).toContain('--yes')
    expect(text).toContain('--no-install')
    expect(vi.mocked(writeFile)).not.toHaveBeenCalled()
    expect(vi.mocked(mkdir)).not.toHaveBeenCalled()
    expect(vi.mocked(execSync)).not.toHaveBeenCalled()
    expect(vi.mocked(execFileSync)).not.toHaveBeenCalled()
  })

  it('-h works the same as --help', async () => {
    const out = captureLogs()
    await run(['init', '-h'])
    out.restore()
    expect(out.lines.join('\n')).toContain('--no-install')
    expect(vi.mocked(writeFile)).not.toHaveBeenCalled()
  })

  it('every command answers --help without running', async () => {
    for (const command of ['dev', 'start', 'migrate', 'build', 'user:create', 'learn', 'telemetry:aggregate']) {
      const out = captureLogs()
      await run([command, '--help'])
      out.restore()
      expect(out.lines.join('\n')).toContain(`valence ${command}`)
    }
  })

  it('valence --help prints the command list', async () => {
    const out = captureLogs()
    await run(['--help'])
    out.restore()
    expect(out.lines.join('\n')).toContain('Usage:')
  })
})
