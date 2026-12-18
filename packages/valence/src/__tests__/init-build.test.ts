import { describe, it, expect, vi, beforeEach } from 'vitest'
import { writeFile } from 'node:fs/promises'
import { execSync } from 'node:child_process'
import { run } from '../cli.js'

vi.mock('node:fs/promises', () => ({
  writeFile: vi.fn(async () => {}),
  mkdir: vi.fn(async () => undefined)
}))

vi.mock('node:child_process', () => ({
  execSync: vi.fn(() => Buffer.from('')),
  execFileSync: vi.fn(() => Buffer.from(''))
}))

function writtenJson (filename: string): { [key: string]: unknown } {
  const call = vi.mocked(writeFile).mock.calls.find(c => String(c[0]).endsWith(filename))
  return JSON.parse(String(call?.[1] ?? '{}')) as { [key: string]: unknown }
}

describe('a fresh scaffold builds', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('installs Node type definitions, which valence.config.ts needs for process.env', async () => {
    await run(['init', 'build-app', '-y', '--no-install', '--no-db', '--no-migrate', '--no-git'])
    const devDependencies = writtenJson('package.json').devDependencies as { [name: string]: string }
    expect(devDependencies['@types/node']).toBeDefined()
  })

  it('skips type-checking dependency .d.ts files the user does not own', async () => {
    await run(['init', 'build-app', '-y', '--no-install', '--no-db', '--no-migrate', '--no-git'])
    const compilerOptions = writtenJson('tsconfig.json').compilerOptions as { [key: string]: unknown }
    expect(compilerOptions.skipLibCheck).toBe(true)
    expect(compilerOptions.types).toEqual(['node'])
  })
})

describe('valence build', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('shows the compiler output instead of swallowing it', async () => {
    await run(['build'])
    const call = vi.mocked(execSync).mock.calls.find(c => String(c[0]).includes('tsc'))
    expect(call).toBeDefined()
    expect(call?.[1]).toMatchObject({ stdio: 'inherit' })
  })
})

describe('scaffolded README', () => {
  beforeEach(() => { vi.clearAllMocks() })

  it('explains how to create the first admin user', async () => {
    await run(['init', 'readme-app', '-y', '--no-install', '--no-db', '--no-migrate', '--no-git'])
    const call = vi.mocked(writeFile).mock.calls.find(c => String(c[0]).endsWith('README.md'))
    expect(String(call?.[1] ?? '')).toContain('user:create')
  })
})
