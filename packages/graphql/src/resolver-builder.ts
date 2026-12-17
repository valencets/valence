/* eslint-disable no-restricted-syntax -- GraphQL resolvers must throw GraphQLError per the graphql-js
   API contract. The graphql-js library catches thrown errors and converts them to GraphQL error
   responses. This is the one legitimate project-wide exception to the no-throw rule. */
import { GraphQLError } from 'graphql'
import type { GraphQLFieldResolver } from 'graphql'
import type { IncomingMessage } from 'node:http'
import type { LocalApi, DocumentRow } from '@valencets/cms'
import type { CollectionConfig, LocalizationConfig } from '@valencets/cms'
import type { PaginatedResult } from '@valencets/cms'
import { singularize, capitalize } from './schema-generator.js'

export interface GraphQLContext {
  readonly req?: IncomingMessage | undefined
}

export interface CollectionResolvers {
  readonly queries: Record<string, GraphQLFieldResolver<unknown, unknown>>
  readonly mutations: Record<string, GraphQLFieldResolver<unknown, unknown>>
}

interface ListArgs {
  readonly page?: number | undefined
  readonly limit?: number | undefined
  readonly sort?: string | undefined
  readonly dir?: 'asc' | 'desc' | undefined
  readonly search?: string | undefined
  readonly locale?: string | undefined
}

interface SingleArgs {
  readonly id: string
  readonly locale?: string | undefined
}

/** What the resolvers need to know beyond the Local API. */
export interface CollectionResolverOptions {
  /** The configured locales: a `locale` argument outside them is refused, and a read with none uses `defaultLocale`. */
  readonly localization?: LocalizationConfig | undefined
}

interface CreateArgs {
  readonly data: Record<string, string | number | boolean | null>
  readonly locale?: string | null | undefined
}

interface UpdateArgs {
  readonly id: string
  readonly data: Record<string, string | number | boolean | null>
  readonly locale?: string | null | undefined
}

interface DeleteArgs {
  readonly id: string
}

function buildOrderBy (
  sort: string | undefined,
  dir: string | undefined
): { field: string; direction: 'asc' | 'desc' } | undefined {
  if (sort === undefined) return undefined
  return { field: sort, direction: dir === 'desc' ? 'desc' : 'asc' }
}

function extractDocs (data: DocumentRow[] | PaginatedResult<DocumentRow>): readonly DocumentRow[] {
  if (Array.isArray(data)) return data
  return (data as PaginatedResult<DocumentRow>).docs
}

// Same bounds as the REST list endpoint, so GraphQL cannot be used to dump a table
const DEFAULT_PER_PAGE = 25
const MAX_PER_PAGE = 100

function clampInt (value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.min(Math.max(min, Math.trunc(value)), max)
}

// Same check and message as REST's `?locale=`. Left out, a localized collection reads in the
// default locale: a GraphQL String cannot carry the stored `{ en: ... }` object, so a read
// with no locale returned null and an error for every localized field. Without a known
// localization the argument passes through unchecked, as before.
function resolveLocale (locale: string | null | undefined, localization: LocalizationConfig | undefined): string | undefined {
  if (localization === undefined) return locale ?? undefined
  if (locale === undefined || locale === null) return localization.defaultLocale
  if (!localization.locales.some(l => l.code === locale)) {
    throw new GraphQLError(`Invalid locale: ${locale}`, { extensions: { code: 'BAD_USER_INPUT' } })
  }
  return locale
}

function buildListResolver (
  api: LocalApi,
  slug: string,
  localization: LocalizationConfig | undefined
): GraphQLFieldResolver<unknown, unknown> {
  return async (_source, args: ListArgs) => {
    const locale = resolveLocale(args.locale, localization)
    const findArgs: Parameters<LocalApi['find']>[0] = {
      collection: slug,
      page: clampInt(args.page, 1, 1, Number.MAX_SAFE_INTEGER),
      perPage: clampInt(args.limit, DEFAULT_PER_PAGE, 1, MAX_PER_PAGE),
      search: args.search,
      locale,
      orderBy: buildOrderBy(args.sort, args.dir)
    }
    const result = await api.find(findArgs)
    return result.match(
      (data) => extractDocs(data),
      (error) => { throw new GraphQLError(error.message) }
    )
  }
}

function buildSingleResolver (
  api: LocalApi,
  slug: string,
  localization: LocalizationConfig | undefined
): GraphQLFieldResolver<unknown, unknown> {
  return async (_source, args: SingleArgs) => {
    const locale = resolveLocale(args.locale, localization)
    const result = await api.findByID({ collection: slug, id: args.id, locale })
    return result.match(
      (doc) => doc,
      (error) => { throw new GraphQLError(error.message) }
    )
  }
}

function buildCountResolver (
  api: LocalApi,
  slug: string
): GraphQLFieldResolver<unknown, unknown> {
  return async () => {
    const result = await api.count({ collection: slug })
    return result.match(
      (count) => count,
      (error) => { throw new GraphQLError(error.message) }
    )
  }
}

// The write returns the stored row, where a localized field is the whole `{ en, es }` object
// a String cannot carry: answer with the document read back in the locale written.
async function readBackIn (
  api: LocalApi,
  slug: string,
  doc: DocumentRow,
  locale: string | undefined,
  localization: LocalizationConfig | undefined
): Promise<DocumentRow> {
  if (localization === undefined || locale === undefined) return doc
  const read = await api.findByID({ collection: slug, id: String(doc.id), locale, includeDrafts: true })
  return read.match(
    (found) => found ?? doc,
    (error) => { throw new GraphQLError(error.message) }
  )
}

function buildCreateResolver (
  api: LocalApi,
  slug: string,
  localization: LocalizationConfig | undefined
): GraphQLFieldResolver<unknown, unknown> {
  return async (_source, args: CreateArgs) => {
    const locale = resolveLocale(args.locale, localization)
    const result = await api.create({ collection: slug, data: args.data, locale })
    const doc = result.match(
      (written) => written,
      (error) => { throw new GraphQLError(error.message) }
    )
    return readBackIn(api, slug, doc, locale, localization)
  }
}

function buildUpdateResolver (
  api: LocalApi,
  slug: string,
  localization: LocalizationConfig | undefined
): GraphQLFieldResolver<unknown, unknown> {
  return async (_source, args: UpdateArgs) => {
    const locale = resolveLocale(args.locale, localization)
    const result = await api.update({ collection: slug, id: args.id, data: args.data, locale })
    const doc = result.match(
      (written) => written,
      (error) => { throw new GraphQLError(error.message) }
    )
    return readBackIn(api, slug, doc, locale, localization)
  }
}

function buildDeleteResolver (
  api: LocalApi,
  slug: string
): GraphQLFieldResolver<unknown, unknown> {
  return async (_source, args: DeleteArgs) => {
    const result = await api.delete({ collection: slug, id: args.id })
    return result.match(
      (doc) => doc,
      (error) => { throw new GraphQLError(error.message) }
    )
  }
}

export function buildCollectionResolvers (
  api: LocalApi,
  collections: readonly CollectionConfig[],
  options: CollectionResolverOptions = {}
): Record<string, CollectionResolvers> {
  const result: Record<string, CollectionResolvers> = {}

  for (const collection of collections) {
    const slug = collection.slug
    const singular = singularize(slug)
    const typeName = capitalize(singular)

    result[slug] = {
      queries: {
        [slug]: buildListResolver(api, slug, options.localization),
        [singular]: buildSingleResolver(api, slug, options.localization),
        [`${slug}Count`]: buildCountResolver(api, slug)
      },
      mutations: {
        [`create${typeName}`]: buildCreateResolver(api, slug, options.localization),
        [`update${typeName}`]: buildUpdateResolver(api, slug, options.localization),
        [`delete${typeName}`]: buildDeleteResolver(api, slug)
      }
    }
  }

  return result
}
