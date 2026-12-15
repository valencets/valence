import { describe, it, expect } from 'vitest'
import { migrationFileName } from '../migrate-generate.js'

describe('migrationFileName', () => {
  it('numbers the file one past the highest version', () => {
    expect(migrationFileName([1, 2, 7], 'add-tags')).toBe('008-add-tags.sql')
  })

  it('starts at 001 in an empty folder', () => {
    expect(migrationFileName([], 'init')).toBe('001-init.sql')
  })

  it('turns the name into a safe file name', () => {
    expect(migrationFileName([1], 'Localize Pages!')).toBe('002-localize-pages.sql')
    expect(migrationFileName([1], '../../etc/passwd')).toBe('002-etc-passwd.sql')
  })

  it('falls back to "schema" when nothing of the name is left', () => {
    expect(migrationFileName([1], '***')).toBe('002-schema.sql')
  })
})
