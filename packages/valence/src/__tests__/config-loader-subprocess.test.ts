import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// When valence.config.ts cannot be imported directly, the loader runs it under tsx in a child
// process and passes the config back as JSON. That JSON listed only some collection keys and
// left out `versions`, so under this path no collection had drafts and the publish scheduler
// never started; `scheduledPublish` was dropped the same way.

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const VALENCE_DIST = pathToFileURL(join(ROOT, 'packages/valence/dist/index.js')).href
const CMS_DIST = pathToFileURL(join(ROOT, 'packages/cms/dist/index.js')).href
// The real tsx CLI; the loader runs <cwd>/node_modules/.bin/tsx
const TSX_CLI = join(dirname(createRequire(import.meta.url).resolve('tsx/package.json')), 'dist', 'cli.mjs')

let projectDir = ''

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), 'valence-loader-'))
  mkdirSync(join(projectDir, 'node_modules', '.bin'), { recursive: true })
  symlinkSync(TSX_CLI, join(projectDir, 'node_modules', '.bin', 'tsx'))
  writeFileSync(join(projectDir, 'package.json'), '{ "type": "module" }')
  writeFileSync(join(projectDir, 'valence.config.ts'), `
import { defineConfig } from '${VALENCE_DIST}'
import { collection, field } from '${CMS_DIST}'

export default defineConfig({
  db: { host: 'localhost', port: 5432, database: 'shop', username: 'u', password: 'p' },
  server: { port: 3000 },
  collections: [
    collection({ slug: 'posts', fields: [field.text({ name: 'title' })], versions: { drafts: true } })
  ],
  scheduledPublish: { intervalMs: 5000 }
})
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
