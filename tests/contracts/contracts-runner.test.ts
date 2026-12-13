import { describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify, stripVTControlCharacters } from 'node:util'

const execFileAsync = promisify(execFile)

describe('contract workspace runner', () => {
  it('loads the contracts project through vitest.contracts.config.ts', async () => {
    const result = await execFileAsync('pnpm', [
      'exec',
      'vitest',
      'run',
      '--config',
      'vitest.contracts.config.ts',
      'tests/contracts/contracts.test.ts',
      // The default reporter only lists files on a TTY; verbose lists them everywhere.
      '--reporter=verbose'
    ], {
      cwd: process.cwd(),
      env: process.env
    })

    // Vitest colours its output when the parent run does, which splits the path with ANSI codes
    expect(stripVTControlCharacters(result.stdout)).toContain('tests/contracts/contracts.test.ts')
  // A nested vitest run with typecheck takes about 5 s on its own, the whole default budget
  }, 60_000)
})
