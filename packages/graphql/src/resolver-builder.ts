/* eslint-disable no-restricted-syntax -- GraphQL resolvers must throw GraphQLError per the graphql-js
   API contract. The graphql-js library catches thrown errors and converts them to GraphQL error
   responses. This is the one legitimate project-wide exception to the no-throw rule. */
import { GraphQLError } from 'graphql'
import type { GraphQLFieldResolver } from 'graphql'
import type { IncomingMessage } from 'node:http'
import type { LocalApi, DocumentRow } from '@valencets/cms'
import type { CollectionConfig, LocalizationConfig } from '@valencets/cms'
import type { PaginatedResult } from '@valencets/cms'
import { flattenFields } from '@valencets/cms'
import type { CmsError } from '@valencets/cms'
import { fromThrowable } from '@valencets/resultkit'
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

type WriteData = Parameters<LocalApi['create']>[0]['data']

interface CreateArgs {
  readonly data: WriteData
  readonly locale?: string | null | undefined
}

interface UpdateArgs {
  readonly id: string
  readonly data: WriteData
  readonly locale?: string | null | undefined
}

interface DeleteArgs {
  readonly id: string
}

// The Local API's code (INVALID_INPUT, NOT_FOUND, ...) goes out as extensions.code, so a client
// can tell a refused input from a server fault the way REST's 400 and 500 do
function cmsGraphQLError (error: CmsError): GraphQLError {
  return new GraphQLError(error.message, { extensions: { code: error.code } })
}

// GraphQL takes a group, array or blocks field as a String; the Local API wants the value
const JSON_TEXT_TYPES: ReadonlySet<string> = new Set(['group', 'array', 'blocks'])

const parseJsonText = fromThrowable(JSON.parse, () => undefined)

function jsonTextFields (collection: CollectionConfig): readonly string[] {
  return flattenFields(collection.fields).filter(f => JSON_TEXT_TYPES.has(f.type)).map(f => f.name)
}

function decodeJsonText (data: WriteData, names: readonly string[]): WriteData {
  const decoded: { [key: string]: unknown } = { ...data }
  const bad: string[] = []
  for (const name of names) {
    const value = data[name]
    if (typeof value !== 'string') continue
    const parsed = parseJsonText(value)
    if (parsed.isErr()) bad.push(`${name}: Invalid JSON`)
    else decoded[name] = parsed.value
  }
  if (bad.length > 0) {
    throw new GraphQLError(`Validation failed: ${bad.join('; ')}`, { extensions: { code: 'INVALID_INPUT' } })
  }
  return decoded as WriteData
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
      (error) => { throw cmsGraphQLError(error) }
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
      (error) => { throw cmsGraphQLError(error) }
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
      (error) => { throw cmsGraphQLError(error) }
    )
  }
}

function localizedFieldNames (collection: CollectionConfig): readonly string[] {
  return flattenFields(collection.fields).filter(f => f.localized === true).map(f => f.name)
}

function isLocaleMap (value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
}

// Each localized field's `{ en, es }` object narrowed to the one locale written
function inLocale (doc: DocumentRow, names: readonly string[], locale: string): DocumentRow {
  const picked: { [key: string]: unknown } = { ...doc }
  for (const name of names) {
    const value: unknown = doc[name]
    if (isLocaleMap(value)) picked[name] = value[locale] ?? null
  }
  return picked as DocumentRow
}

// The write returns the stored row, where a localized field is the whole `{ en, es }` object
// a String cannot carry: answer with the document read back in the locale written. The write
// has committed by then, so a failed or empty read answers from the written row instead of
// reporting an error for a write that landed.
async function readBackIn (
  api: LocalApi,
  collection: CollectionConfig,
  doc: DocumentRow,
  locale: string | undefined,
  localization: LocalizationConfig | undefined
): Promise<DocumentRow> {
  if (localization === undefined || locale === undefined) return doc
  const read = await api.findByID({ collection: collection.slug, id: String(doc.id), locale, includeDrafts: true })
  const fromWrite = (): DocumentRow => inLocale(doc, localizedFieldNames(collection), locale)
  return read.match(
    (found) => found ?? fromWrite(),
    () => fromWrite()
  )
}

function buildCreateResolver (
  api: LocalApi,
  collection: CollectionConfig,
  localization: LocalizationConfig | undefined
): GraphQLFieldResolver<unknown, unknown> {
  const slug = collection.slug
  const jsonNames = jsonTextFields(collection)
  return async (_source, args: CreateArgs) => {
    const locale = resolveLocale(args.locale, localization)
    const result = await api.create({ collection: slug, data: decodeJsonText(args.data, jsonNames), locale })
    const doc = result.match(
      (written) => written,
      (error) => { throw cmsGraphQLError(error) }
    )
    return readBackIn(api, collection, doc, locale, localization)
  }
}

function buildUpdateResolver (
  api: LocalApi,
  collection: CollectionConfig,
  localization: LocalizationConfig | undefined
): GraphQLFieldResolver<unknown, unknown> {
  const slug = collection.slug
  const jsonNames = jsonTextFields(collection)
  return async (_source, args: UpdateArgs) => {
    const locale = resolveLocale(args.locale, localization)
    const result = await api.update({ collection: slug, id: args.id, data: decodeJsonText(args.data, jsonNames), locale })
    const doc = result.match(
      (written) => written,
      (error) => { throw cmsGraphQLError(error) }
    )
    return readBackIn(api, collection, doc, locale, localization)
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
      (error) => { throw cmsGraphQLError(error) }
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
        [`create${typeName}`]: buildCreateResolver(api, collection, options.localization),
        [`update${typeName}`]: buildUpdateResolver(api, collection, options.localization),
        [`delete${typeName}`]: buildDeleteResolver(api, slug)
      }
    }
  }

  return result
}
