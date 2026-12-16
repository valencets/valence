import { describe, it, expect } from 'vitest'
import { generateSchemaSyncSql, generateCreateTableSql } from '../db/migration-generator.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'

// The migration a valence app needs to bring its database up to its config:
// new tables, new columns, and localized fields turned into JSONB. Nothing
// is dropped; mismatches it will not touch come back as notes.

const LOCALE = { defaultLocale: 'en' }

const authors = collection({
  slug: 'authors',
  fields: [field.text({ name: 'name', required: true })]
})

const pages = collection({
  slug: 'pages',
  fields: [
    field.text({ name: 'title', required: true, localized: true }),
    field.textarea({ name: 'summary', localized: true }),
    field.number({ name: 'order' })
  ]
})

function table (columns: Record<string, string>): ReadonlyMap<string, string> {
  return new Map(Object.entries(columns))
}

const PAGES_TEXT = table({
  id: 'uuid',
  title: 'text',
  summary: 'text',
  order: 'integer',
  created_at: 'timestamp with time zone',
  updated_at: 'timestamp with time zone',
  deleted_at: 'timestamp with time zone',
  search_vector: 'tsvector'
})

const PAGES_JSONB = table({
  id: 'uuid',
  title: 'jsonb',
  summary: 'jsonb',
  order: 'integer',
  created_at: 'timestamp with time zone',
  updated_at: 'timestamp with time zone',
  deleted_at: 'timestamp with time zone',
  search_vector: 'tsvector'
})

describe('generateSchemaSyncSql()', () => {
  it('creates every missing table, referenced tables first', () => {
    const comments = collection({
      slug: 'comments',
      fields: [field.text({ name: 'body' }), field.relation({ name: 'author', relationTo: 'authors' })]
    })
    const plan = generateSchemaSyncSql([comments, authors], new Map()).unwrap()
    expect(plan.sql).toContain(generateCreateTableSql(authors))
    expect(plan.sql).toContain(generateCreateTableSql(comments))
    expect(plan.sql.indexOf('CREATE TABLE IF NOT EXISTS "authors"')).toBeLessThan(plan.sql.indexOf('CREATE TABLE IF NOT EXISTS "comments"'))
  })

  it('makes localized columns JSONB in new tables when localization is on', () => {
    const plan = generateSchemaSyncSql([pages], new Map(), LOCALE).unwrap()
    expect(plan.sql).toContain('"title" JSONB NOT NULL')
    expect(plan.sql).toContain('"summary" JSONB')
    expect(plan.sql).toContain('"order" INTEGER')
  })

  it('keeps localized columns TEXT when localization is off', () => {
    const plan = generateSchemaSyncSql([pages], new Map()).unwrap()
    expect(plan.sql).toContain('"title" TEXT NOT NULL')
    expect(plan.sql).not.toContain('JSONB')
  })

  it('returns nothing when the database already matches', () => {
    const plan = generateSchemaSyncSql([pages], new Map([['pages', PAGES_JSONB]]), LOCALE).unwrap()
    expect(plan).toEqual({ sql: '', notes: [] })
    const plain = generateSchemaSyncSql([pages], new Map([['pages', PAGES_TEXT]])).unwrap()
    expect(plain).toEqual({ sql: '', notes: [] })
  })

  it('adds missing columns, with their index and foreign key', () => {
    const withMore = collection({
      slug: 'pages',
      fields: [
        ...pages.fields,
        field.text({ name: 'subtitle' }),
        field.relation({ name: 'author', relationTo: 'authors' })
      ]
    })
    const existing = new Map([['pages', PAGES_TEXT], ['authors', table({ id: 'uuid' })]])
    const plan = generateSchemaSyncSql([withMore], existing).unwrap()
    expect(plan.sql).toContain('ALTER TABLE "pages" ADD COLUMN IF NOT EXISTS "subtitle" TEXT;')
    expect(plan.sql).toContain('ALTER TABLE "pages" ADD COLUMN IF NOT EXISTS "author" UUID;')
    expect(plan.sql).toContain('ALTER TABLE "pages" ADD FOREIGN KEY ("author") REFERENCES "authors"("id");')
    expect(plan.sql).toContain('CREATE INDEX IF NOT EXISTS "idx_pages_author" ON "pages" ("author");')
    expect(plan.sql).not.toContain('ADD COLUMN IF NOT EXISTS "title"')
    // subtitle is searchable, so the search trigger is rebuilt to include it
    expect(plan.sql).toContain('COALESCE(NEW."subtitle", \'\')')
  })

  it('warns in the SQL when an added NOT NULL column has no default', () => {
    const withRequired = collection({ slug: 'pages', fields: [...pages.fields, field.text({ name: 'code', required: true })] })
    const plan = generateSchemaSyncSql([withRequired], new Map([['pages', PAGES_TEXT]])).unwrap()
    expect(plan.sql).toMatch(/-- .*rows.*\nALTER TABLE "pages" ADD COLUMN IF NOT EXISTS "code" TEXT NOT NULL;/)
  })

  it('turns existing TEXT columns of localized fields into JSONB under the default locale', () => {
    const plan = generateSchemaSyncSql([pages], new Map([['pages', PAGES_TEXT]]), LOCALE).unwrap()
    expect(plan.sql).toContain(
      'ALTER TABLE "pages" ALTER COLUMN "title" TYPE JSONB USING CASE WHEN "title" IS NULL THEN NULL ELSE jsonb_build_object(\'en\', "title") END;'
    )
    expect(plan.sql).toContain('ALTER COLUMN "summary" TYPE JSONB')
    expect(plan.sql).not.toContain('ALTER COLUMN "order"')
  })

  describe('a localized select', () => {
    const posts = collection({
      slug: 'posts',
      fields: [
        field.text({ name: 'title' }),
        field.select({ name: 'tone', localized: true, options: [{ label: 'Calm', value: 'calm' }, { label: "It's loud", value: "it's loud" }] })
      ]
    })
    const POSTS_TEXT = table({ id: 'uuid', title: 'text', tone: 'text', created_at: 'timestamp with time zone', updated_at: 'timestamp with time zone', deleted_at: 'timestamp with time zone', search_vector: 'tsvector' })

    // A text IN (...) check on a JSONB column cannot be created, and an existing
    // one stops ALTER ... TYPE JSONB, so the option check must look at each locale's value.
    it('checks every locale value against the options in a new table', () => {
      const plan = generateSchemaSyncSql([posts], new Map(), LOCALE).unwrap()
      expect(plan.sql).toContain('"tone" JSONB CHECK (')
      expect(plan.sql).not.toContain('"tone" IN (')
      expect(plan.sql).toContain('jsonb_path_exists("tone"')
      expect(plan.sql).toContain('\'{"o":["calm","it\'\'s loud"]}\'')
    })

    it('keeps the plain option check when localization is off', () => {
      const plan = generateSchemaSyncSql([posts], new Map()).unwrap()
      expect(plan.sql).toContain('"tone" TEXT CHECK ("tone" IN (\'calm\', \'it\'\'s loud\'))')
    })

    it('drops the old text check, converts the column, then adds the JSONB check on an existing table', () => {
      const plan = generateSchemaSyncSql([posts], new Map([['posts', POSTS_TEXT]]), LOCALE).unwrap()
      const drop = plan.sql.indexOf('DROP CONSTRAINT')
      const alter = plan.sql.indexOf('ALTER TABLE "posts" ALTER COLUMN "tone" TYPE JSONB')
      const add = plan.sql.indexOf('ALTER TABLE "posts" ADD CHECK (')
      expect(drop).toBeGreaterThan(-1)
      expect(alter).toBeGreaterThan(drop)
      expect(add).toBeGreaterThan(alter)
      expect(plan.sql).not.toContain('"tone" IN (')
    })

    // `valence migrate` swallows NOTICEs, so the only place a dropped hand-added check
    // can show up is the plan: a note for migrate:generate and a comment in the SQL.
    it('notes that converting the column drops every check on it alone', () => {
      const plan = generateSchemaSyncSql([posts], new Map([['posts', POSTS_TEXT]]), LOCALE).unwrap()
      const note = plan.notes.find(n => n.startsWith('posts.tone '))
      expect(note).toMatch(/drops every CHECK on posts\.tone alone/)
      expect(note).toMatch(/added by hand/)
      expect(note).toMatch(/options/)
      expect(plan.sql).toMatch(/^-- .*every CHECK on posts\.tone alone/m)
      expect(plan.sql.indexOf('-- ')).toBeLessThan(plan.sql.indexOf('DROP CONSTRAINT'))
    })

    it('adds no such note for a new column or a plain select', () => {
      const noTone = new Map(POSTS_TEXT)
      noTone.delete('tone')
      expect(generateSchemaSyncSql([posts], new Map([['posts', noTone]]), LOCALE).unwrap().notes).toEqual([])
      expect(generateSchemaSyncSql([posts], new Map([['posts', POSTS_TEXT]])).unwrap().notes).toEqual([])
    })

    it('adds a new localized select column with the JSONB check', () => {
      const noTone = new Map(POSTS_TEXT)
      noTone.delete('tone')
      const plan = generateSchemaSyncSql([posts], new Map([['posts', noTone]]), LOCALE).unwrap()
      expect(plan.sql).toContain('ADD COLUMN IF NOT EXISTS "tone" JSONB CHECK (')
      expect(plan.sql).not.toContain('"tone" IN (')
    })
  })

  it('rebuilds the search trigger and backfills it when a searchable column changes', () => {
    const plan = generateSchemaSyncSql([pages], new Map([['pages', PAGES_TEXT]]), LOCALE).unwrap()
    expect(plan.sql).toContain('CREATE OR REPLACE FUNCTION pages_search_update()')
    expect(plan.sql).toContain('to_tsvector(\'english\', COALESCE(NEW."title", \'{}\'::jsonb))')
    expect(plan.sql).toContain('DROP TRIGGER IF EXISTS "pages_search_update" ON "pages";')
    expect(plan.sql).toContain('CREATE TRIGGER "pages_search_update"')
    expect(plan.sql).toContain('UPDATE "pages" SET "search_vector" = NULL;')
    expect(plan.sql.indexOf('TYPE JSONB')).toBeLessThan(plan.sql.indexOf('CREATE OR REPLACE FUNCTION'))
  })

  it('adds search to an existing table that lacks it', () => {
    const noSearch = table({ id: 'uuid', name: 'text', created_at: 'timestamp with time zone', updated_at: 'timestamp with time zone', deleted_at: 'timestamp with time zone' })
    const plan = generateSchemaSyncSql([authors], new Map([['authors', noSearch]])).unwrap()
    expect(plan.sql).toContain('ALTER TABLE "authors" ADD COLUMN IF NOT EXISTS "search_vector" TSVECTOR;')
    expect(plan.sql).toContain('CREATE INDEX IF NOT EXISTS "authors_search_idx" ON "authors" USING GIN (search_vector);')
    expect(plan.sql).toContain('CREATE TRIGGER "authors_search_update"')
  })

  it('leaves a JSONB column of a field that is not localized alone and says so', () => {
    const plan = generateSchemaSyncSql([pages], new Map([['pages', PAGES_JSONB]])).unwrap()
    expect(plan.sql).toBe('')
    expect(plan.notes).toHaveLength(2)
    expect(plan.notes[0]).toContain('pages.title')
  })

  it('never drops columns the config no longer has, and notes them', () => {
    const extra = new Map(PAGES_TEXT)
    extra.set('legacy', 'text')
    const plan = generateSchemaSyncSql([pages], new Map([['pages', extra]])).unwrap()
    expect(plan.sql).toBe('')
    expect(plan.notes.some(n => n.includes('pages.legacy'))).toBe(true)
  })

  it('gives auth collections their email and password_hash columns, and keeps the hash out of search', () => {
    const users = collection({ slug: 'users', auth: true, fields: [field.text({ name: 'name' })] })
    const plan = generateSchemaSyncSql([users], new Map()).unwrap()
    expect(plan.sql).toContain('"email" TEXT NOT NULL UNIQUE')
    expect(plan.sql).toContain('"password_hash" TEXT NOT NULL')
    expect(plan.sql).not.toContain('NEW."password_hash"')
  })

  it('rejects a default locale that is not a plain language tag', () => {
    const result = generateSchemaSyncSql([pages], new Map([['pages', PAGES_TEXT]]), { defaultLocale: "en'); DROP TABLE pages; --" })
    expect(result.isErr()).toBe(true)
  })

  it('rejects a collection slug that is not a safe identifier', () => {
    const bad = collection({ slug: 'bad slug', fields: [field.text({ name: 'x' })] })
    expect(generateSchemaSyncSql([bad], new Map()).isErr()).toBe(true)
  })
})
