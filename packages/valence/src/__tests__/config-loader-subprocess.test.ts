import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

// When valence.config.ts cannot be imported directly, the loader runs it under tsx in a child
// process and passes the config back as JSON. That JSON listed only some collection keys and
// left out `versions`, so under this path no collection had drafts and the publish scheduler
// never started; `scheduledPublish` was dropped the same way.

// The real tsx CLI; the loader runs <cwd>/node_modules/.bin/tsx
const TSX_CLI = join(dirname(createRequire(import.meta.url).resolve('tsx/package.json')), 'dist', 'cli.mjs')

let projectDir = ''

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), 'valence-loader-'))
  mkdirSync(join(projectDir, 'node_modules', '.bin'), { recursive: true })
  symlinkSync(TSX_CLI, join(projectDir, 'node_modules', '.bin', 'tsx'))
  writeFileSync(join(projectDir, 'package.json'), '{ "type": "module" }')
  // The shape defineConfig returns (an Ok result), written out so the child process does not
  // have to load the whole framework: that took over 15 s, the loader's limit, on a busy machine.
  writeFileSync(join(projectDir, 'valence.config.ts'), `
const config = {
  collections: [{ slug: 'posts', fields: [{ type: 'text', name: 'title' }], versions: { drafts: true } }],
  scheduledPublish: { enabled: true, intervalMs: 5000 }
}
export default { isOk: (): boolean => true, value: config }
`)
  vi.spyOn(process, 'cwd').mockReturnValue(projectDir)
  // The direct import fails, as it does when no TypeScript loader is registered
  vi.doMock(join(projectDir, 'valence.config.ts'), () => Promise.reject(new Error('no loader')))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.doUnmock(join(projectDir, 'valence.config.ts'))
  rmSync(projectDir, { recursive: true, force: true })
})

describe('loadUserConfig through the tsx subprocess', () => {
  it('keeps each collection\'s versions and the scheduledPublish settings', async () => {
    const { loadUserConfig } = await import('../config-loader.js')

    const config = await loadUserConfig()

    expect(config?.collections.map((c) => [c.slug, c.versions?.drafts])).toEqual([['posts', true]])
    expect(config?.scheduledPublish).toEqual({ enabled: true, intervalMs: 5000 })
  }, 30_000)
})
