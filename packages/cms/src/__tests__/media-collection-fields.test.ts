import { describe, it, expect } from 'vitest'
import { buildCms } from '../config/cms-config.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'
import { generateCreateTableSql } from '../db/migration-generator.js'
import { getValidFieldNames } from '../db/sql-sanitize.js'
import { injectMediaFields } from '../media/media-config.js'
import { makeMockPool } from './test-helpers.js'

// #390: the guide says `upload: true` injects the file fields, but nothing called
// getMediaFields(), so an upload collection had nowhere to keep the file it described.

const media = collection({ slug: 'media', upload: true, fields: [field.text({ name: 'alt' })] })

function fieldNames (fields: readonly { readonly name: string }[]): string[] {
  return fields.map(f => f.name)
}

describe('upload collections get the media fields', () => {
  it('buildCms registers filename, mimeType, filesize, storedPath and altText on an upload collection', () => {
    const cms = buildCms({ db: makeMockPool(), secret: 's', collections: [media] }).unwrap()
    const names = fieldNames(cms.collections.get('media').unwrap().fields)
    expect(names).toEqual(['alt', 'filename', 'mimeType', 'filesize', 'storedPath', 'altText'])
  })

  it('leaves collections without upload alone', () => {
    const posts = collection({ slug: 'posts', fields: [field.text({ name: 'title' })] })
    const cms = buildCms({ db: makeMockPool(), secret: 's', collections: [posts] }).unwrap()
    expect(fieldNames(cms.collections.get('posts').unwrap().fields)).toEqual(['title'])
  })

  it('keeps a field the collection already declares under the same name', () => {
    const own = collection({ slug: 'files', upload: true, fields: [field.text({ name: 'altText', label: 'Alt' })] })
    const injected = injectMediaFields(own)
    expect(fieldNames(injected.fields).filter(n => n === 'altText')).toHaveLength(1)
    expect(injected.fields[0]?.label).toBe('Alt')
  })

  it('generateCreateTableSql writes the media columns for an upload collection', () => {
    const sql = generateCreateTableSql(media)
    expect(sql).toContain('"filename" TEXT NOT NULL')
    expect(sql).toContain('"mimeType" TEXT NOT NULL')
    expect(sql).toContain('"filesize"')
    expect(sql).toContain('"storedPath" TEXT NOT NULL')
    expect(sql).toContain('"altText" TEXT')
  })

  it('lets the query builder write the focal point and sizes columns the generator adds', () => {
    const images = collection({
      slug: 'images',
      upload: { focalPoint: true, imageSizes: [{ name: 'thumb', width: 100, height: 100 }] },
      fields: []
    })
    const names = getValidFieldNames(injectMediaFields(images))
    expect(names.has('focalX')).toBe(true)
    expect(names.has('focalY')).toBe(true)
    expect(names.has('sizes')).toBe(true)
    expect(getValidFieldNames(injectMediaFields(media)).has('focalX')).toBe(false)
  })
})
