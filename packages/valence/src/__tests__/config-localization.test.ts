import { describe, it, expect, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig } from '../define-config.js'
import type { ValenceConfig } from '../define-config.js'
import { loadUserConfig } from '../config-loader.js'

// `localization` was a buildCms-only option: zod dropped the key from
// valence.config.ts without a word, so a valence app could not turn on the
// localized admin and API at all.

const base: ValenceConfig = {
  db: { host: 'localhost', port: 5432, database: 'app', username: 'app', password: 'secret' },
  server: { port: 3000 },
  collections: []
}

const localization = {
  defaultLocale: 'en',
  locales: [{ code: 'en', label: 'English' }, { code: 'es', label: 'Español' }],
  fallback: true
}

describe('defineConfig localization', () => {
  it('keeps the localization block', () => {
    const resolved = defineConfig({ ...base, localization }).unwrap()
    expect(resolved.localization).toEqual(localization)
  })

  it('leaves localization undefined when it is not set', () => {
    expect(defineConfig(base).unwrap().localization).toBeUndefined()
  })

  it('rejects an empty locales list', () => {
    const result = defineConfig({ ...base, localization: { defaultLocale: 'en', locales: [] } })
    expect(result.isErr()).toBe(true)
    expect(result.isErr() && result.error.message).toContain('localization.locales')
  })

  it('rejects a defaultLocale that is not one of the locales', () => {
    const result = defineConfig({ ...base, localization: { defaultLocale: 'fr', locales: localization.locales } })
    expect(result.isErr()).toBe(true)
    expect(result.isErr() && result.error.message).toContain('defaultLocale "fr"')
  })

  it('rejects a locale code that is not a plain language tag', () => {
    const result = defineConfig({ ...base, localization: { defaultLocale: 'en', locales: [{ code: 'en', label: 'English' }, { code: "es'); --", label: 'x' }] } })
    expect(result.isErr()).toBe(true)
  })
})

// The same block as `localization`, written out as config source; a fixed string
// rather than generated code, so the test writes no code built from a value.
const LOCALIZATION_SOURCE = "{ defaultLocale: 'en', locales: [{ code: 'en', label: 'English' }, { code: 'es', label: 'Español' }], fallback: true }"

describe('loadUserConfig localization', () => {
  let dir = ''

  afterEach(() => {
    vi.restoreAllMocks()
    if (dir !== '') rmSync(dir, { recursive: true, force: true })
    dir = ''
  })

  it('passes localization through from valence.config.ts', async () => {
    dir = mkdtempSync(join(tmpdir(), 'valence-locale-cfg-'))
    writeFileSync(join(dir, 'valence.config.ts'), `export default { isOk: () => true, value: { collections: [], server: {}, localization: ${LOCALIZATION_SOURCE} } }\n`)
    vi.spyOn(process, 'cwd').mockReturnValue(dir)
    const loaded = await loadUserConfig()
    expect(loaded?.localization).toEqual(localization)
  })
})
