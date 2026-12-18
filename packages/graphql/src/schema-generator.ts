import {
  GraphQLSchema,
  GraphQLObjectType,
  GraphQLInputObjectType,
  GraphQLEnumType,
  GraphQLList,
  GraphQLString,
  GraphQLInt,
  GraphQLFloat,
  GraphQLBoolean,
  GraphQLNonNull
} from 'graphql'
import type {
  GraphQLOutputType,
  GraphQLInputType,
  GraphQLFieldConfigMap,
  GraphQLInputFieldConfigMap,
  GraphQLFieldConfig,
  GraphQLFieldResolver
} from 'graphql'
import type {
  CollectionConfig,
  FieldConfig,
  RelationFieldConfig,
  SelectFieldConfig,
  MultiselectFieldConfig,
  NumberFieldConfig,
  GroupFieldConfig,
  ArrayFieldConfig,
  BlocksFieldConfig,
  LocalApi
} from '@valencets/cms'
import { flattenFields } from '@valencets/cms'
import { buildCollectionResolvers } from './resolver-builder.js'
import type { CollectionResolverOptions } from './resolver-builder.js'

export function singularize (slug: string): string {
  if (slug.endsWith('ies')) return slug.slice(0, -3) + 'y'
  if (slug.endsWith('s')) return slug.slice(0, -1)
  return slug
}

export function capitalize (str: string): string {
  if (str.length === 0) return str
  return str[0]!.toUpperCase() + str.slice(1)
}

function getTypeName (slug: string): string {
  return capitalize(singularize(slug))
}

// --- Type registry to prevent duplicate named types ---

type NamedGraphQLType = GraphQLEnumType | GraphQLObjectType

class TypeRegistry {
  private readonly cache = new Map<string, NamedGraphQLType>()

  getOrCreate (name: string, factory: () => NamedGraphQLType): NamedGraphQLType {
    const existing = this.cache.get(name)
    if (existing !== undefined) return existing
    const created = factory()
    this.cache.set(name, created)
    return created
  }
}

// Named types are prefixed with the owning collection type (and parent field path) so
// two collections with a `status` select or a `meta` group get separate types.
interface TypeScope {
  readonly registry: TypeRegistry
  readonly prefix: string
}

function childScope (scope: TypeScope, fieldName: string): TypeScope {
  return { registry: scope.registry, prefix: `${scope.prefix}_${fieldName}` }
}

// --- Field-to-type resolvers using the registry ---

function buildSelectEnumType (field: SelectFieldConfig, scope: TypeScope): GraphQLEnumType {
  const enumName = `${scope.prefix}_${field.name}_enum`
  return scope.registry.getOrCreate(enumName, () =>
    new GraphQLEnumType({
      name: enumName,
      values: Object.fromEntries(
        field.options.map(opt => [opt.value, { value: opt.value }])
      )
    })
  ) as GraphQLEnumType
}

function buildGroupObjectType (field: GroupFieldConfig, scope: TypeScope): GraphQLObjectType {
  const typeName = `${scope.prefix}_${field.name}_group`
  const inner = childScope(scope, field.name)
  return scope.registry.getOrCreate(typeName, () =>
    new GraphQLObjectType({
      name: typeName,
      fields: () => Object.fromEntries(
        field.fields.map(child => [child.name, { type: resolveOutputType(child, inner) }])
      )
    })
  ) as GraphQLObjectType
}

function buildArrayItemType (field: ArrayFieldConfig, scope: TypeScope): GraphQLObjectType {
  const typeName = `${scope.prefix}_${field.name}_item`
  const inner = childScope(scope, field.name)
  return scope.registry.getOrCreate(typeName, () =>
    new GraphQLObjectType({
      name: typeName,
      fields: () => Object.fromEntries(
        field.fields.map(child => [child.name, { type: resolveOutputType(child, inner) }])
      )
    })
  ) as GraphQLObjectType
}

type OutputTypeResolver = (field: FieldConfig, scope: TypeScope) => GraphQLOutputType

const OUTPUT_TYPE_MAP: { [K in FieldConfig['type']]: OutputTypeResolver } = {
  text: () => GraphQLString,
  textarea: () => GraphQLString,
  richtext: () => GraphQLString,
  number: (field) => {
    const f = field as NumberFieldConfig
    return f.hasDecimals === true ? GraphQLFloat : GraphQLInt
  },
  boolean: () => GraphQLBoolean,
  select: (field, scope) => buildSelectEnumType(field as SelectFieldConfig, scope),
  multiselect: (field, scope) => {
    const enumType = buildSelectEnumType(
      { ...field as MultiselectFieldConfig, type: 'select' },
      scope
    )
    return new GraphQLList(enumType)
  },
  date: () => GraphQLString,
  slug: () => GraphQLString,
  media: () => GraphQLString,
  relation: () => GraphQLString,
  group: (field, scope) => buildGroupObjectType(field as GroupFieldConfig, scope),
  email: () => GraphQLString,
  url: () => GraphQLString,
  password: () => GraphQLString,
  json: () => GraphQLString,
  color: () => GraphQLString,
  array: (field, scope) => {
    const itemType = buildArrayItemType(field as ArrayFieldConfig, scope)
    return new GraphQLList(itemType)
  },
  blocks: (field, scope) => {
    const f = field as BlocksFieldConfig
    const firstBlock = f.blocks[0]
    if (firstBlock === undefined) return new GraphQLList(GraphQLString)
    // Inline block type — not cached since block types are per-field
    const blockType = new GraphQLObjectType({
      name: `${scope.prefix}_${f.name}_${firstBlock.slug}_block`,
      fields: () => Object.fromEntries(
        firstBlock.fields.map(child => [child.name, { type: GraphQLString }])
      )
    })
    return new GraphQLList(blockType)
  },
  // Layout fields are visual containers flattened before iteration.
  // These entries are safety fallbacks — flattenFields() ensures they are
  // never reached in practice.
  tabs: () => GraphQLString,
  row: () => GraphQLString,
  collapsible: () => GraphQLString
}

function resolveOutputType (field: FieldConfig, scope: TypeScope): GraphQLOutputType {
  const resolver = OUTPUT_TYPE_MAP[field.type]
  return resolver(field, scope)
}

// --- Input type resolver ---

function resolveInputType (field: FieldConfig, scope: TypeScope): GraphQLInputType {
  // Complex output-only types fall back to GraphQLString for input
  const stringInputTypes = new Set<FieldConfig['type']>(['group', 'array', 'blocks'])
  if (stringInputTypes.has(field.type)) return GraphQLString

  // select/multiselect enums are valid input types — reuse via registry
  if (field.type === 'select') {
    return buildSelectEnumType(field as SelectFieldConfig, scope)
  }
  if (field.type === 'multiselect') {
    const enumType = buildSelectEnumType(
      { ...field as MultiselectFieldConfig, type: 'select' },
      scope
    )
    return new GraphQLList(enumType)
  }

  // All remaining types map to scalars
  return resolveOutputType(field, scope) as GraphQLInputType
}

/** `partial`: every field optional, for an update that sends only what it changes. */
function buildInputFields (
  fields: readonly FieldConfig[],
  scope: TypeScope,
  partial = false
): GraphQLInputFieldConfigMap {
  const result: GraphQLInputFieldConfigMap = {}
  for (const field of fields) {
    const inputType = resolveInputType(field, scope)
    // The Local API fills a left-out field from its default (never a password's)
    const hasDefault = field.defaultValue !== undefined && field.defaultValue !== null && field.type !== 'password'
    const wrapped = field.required === true && !hasDefault && !partial
      ? new GraphQLNonNull(inputType)
      : inputType
    result[field.name] = { type: wrapped }
  }
  return result
}

// --- Build all collection types ---

interface CollectionTypes {
  readonly objectType: GraphQLObjectType
  readonly inputType: GraphQLInputObjectType
  readonly updateInputType: GraphQLInputObjectType
  readonly config: CollectionConfig
}

// A json field is a String, but the Local API reads its JSONB column as the value itself:
// an object or array goes out as its JSON text, which a String can carry
function jsonTextResolver (name: string): GraphQLFieldResolver<unknown, unknown> {
  return (source) => {
    const value = (source as { readonly [key: string]: unknown } | null)?.[name]
    return value === null || value === undefined || typeof value === 'string' ? value : JSON.stringify(value)
  }
}

function buildObjectFields (
  config: CollectionConfig,
  typeMap: Map<string, CollectionTypes>,
  scope: TypeScope
): GraphQLFieldConfigMap<unknown, unknown> {
  const result: GraphQLFieldConfigMap<unknown, unknown> = {
    id: { type: GraphQLString }
  }

  for (const field of flattenFields(config.fields)) {
    if (field.type === 'relation') {
      const relationField = field as RelationFieldConfig
      const related = typeMap.get(relationField.relationTo)
      const resolvedType: GraphQLOutputType = related !== undefined
        ? related.objectType
        : GraphQLString
      result[field.name] = { type: resolvedType }
    } else if (field.type === 'json') {
      result[field.name] = { type: GraphQLString, resolve: jsonTextResolver(field.name) }
    } else {
      result[field.name] = { type: resolveOutputType(field, scope) }
    }
  }

  if (config.timestamps) {
    result['created_at'] = { type: GraphQLString }
    result['updated_at'] = { type: GraphQLString }
  }

  return result
}

function buildCollectionTypes (
  collections: readonly CollectionConfig[]
): Map<string, CollectionTypes> {
  const typeMap = new Map<string, CollectionTypes>()
  const registry = new TypeRegistry()

  for (const config of collections) {
    const typeName = getTypeName(config.slug)
    const scope: TypeScope = { registry, prefix: typeName }

    const objectType: GraphQLObjectType = new GraphQLObjectType({
      name: typeName,
      fields: () => buildObjectFields(config, typeMap, scope)
    })

    const inputType = new GraphQLInputObjectType({
      name: `${typeName}Input`,
      fields: () => buildInputFields(flattenFields(config.fields), scope)
    })

    // The Local API checks only the fields an update sends, so none is required here
    const updateInputType = new GraphQLInputObjectType({
      name: `${typeName}UpdateInput`,
      fields: () => buildInputFields(flattenFields(config.fields), scope, true)
    })

    typeMap.set(config.slug, { objectType, inputType, updateInputType, config })
  }

  return typeMap
}

// --- Helpers to attach resolvers conditionally ---

type Resolver = GraphQLFieldResolver<unknown, unknown>
type ResolverRecord = Record<string, Resolver>

function withResolver (
  base: GraphQLFieldConfig<unknown, unknown>,
  resolver: Resolver | undefined
): GraphQLFieldConfig<unknown, unknown> {
  if (resolver === undefined) return base
  return { ...base, resolve: resolver }
}

// --- Query and mutation builders ---

function buildQueryFields (
  typeMap: Map<string, CollectionTypes>,
  resolverMap: Record<string, ResolverRecord> | undefined
): GraphQLFieldConfigMap<unknown, unknown> {
  const fields: GraphQLFieldConfigMap<unknown, unknown> = {}

  for (const [slug, { objectType }] of typeMap) {
    const singular = singularize(slug)
    const collectionResolvers = resolverMap?.[slug]

    fields[slug] = withResolver(
      {
        type: new GraphQLList(objectType),
        args: {
          page: { type: GraphQLInt },
          limit: { type: GraphQLInt },
          sort: { type: GraphQLString },
          search: { type: GraphQLString },
          locale: { type: GraphQLString }
        }
      },
      collectionResolvers?.[slug]
    )

    fields[singular] = withResolver(
      {
        type: objectType,
        args: {
          id: { type: new GraphQLNonNull(GraphQLString) },
          locale: { type: GraphQLString }
        }
      },
      collectionResolvers?.[singular]
    )

    fields[`${slug}Count`] = withResolver(
      { type: GraphQLInt },
      collectionResolvers?.[`${slug}Count`]
    )
  }

  return fields
}

function buildMutationFields (
  typeMap: Map<string, CollectionTypes>,
  resolverMap: Record<string, ResolverRecord> | undefined
): GraphQLFieldConfigMap<unknown, unknown> {
  const fields: GraphQLFieldConfigMap<unknown, unknown> = {}

  for (const [slug, { objectType, inputType, updateInputType }] of typeMap) {
    const singular = singularize(slug)
    const typeName = capitalize(singular)
    const collectionMutations = resolverMap?.[slug]

    fields[`create${typeName}`] = withResolver(
      {
        type: objectType,
        args: {
          data: { type: new GraphQLNonNull(inputType) },
          locale: { type: GraphQLString }
        }
      },
      collectionMutations?.[`create${typeName}`]
    )

    fields[`update${typeName}`] = withResolver(
      {
        type: objectType,
        args: {
          id: { type: new GraphQLNonNull(GraphQLString) },
          data: { type: new GraphQLNonNull(updateInputType) },
          locale: { type: GraphQLString }
        }
      },
      collectionMutations?.[`update${typeName}`]
    )

    fields[`delete${typeName}`] = withResolver(
      {
        type: objectType,
        args: {
          id: { type: new GraphQLNonNull(GraphQLString) }
        }
      },
      collectionMutations?.[`delete${typeName}`]
    )
  }

  return fields
}

// --- Main export ---

export function generateGraphQLSchema (
  collections: readonly CollectionConfig[],
  api?: LocalApi,
  options?: CollectionResolverOptions
): GraphQLSchema {
  const typeMap = buildCollectionTypes(collections)

  let queryResolverMap: Record<string, ResolverRecord> | undefined
  let mutationResolverMap: Record<string, ResolverRecord> | undefined

  if (api !== undefined) {
    const collectionResolvers = buildCollectionResolvers(api, collections, options)
    queryResolverMap = {}
    mutationResolverMap = {}
    for (const [slug, resolvers] of Object.entries(collectionResolvers)) {
      queryResolverMap[slug] = resolvers.queries
      mutationResolverMap[slug] = resolvers.mutations
    }
  }

  const QueryType = new GraphQLObjectType({
    name: 'Query',
    fields: () => buildQueryFields(typeMap, queryResolverMap)
  })

  const MutationType = new GraphQLObjectType({
    name: 'Mutation',
    fields: () => buildMutationFields(typeMap, mutationResolverMap)
  })

  return new GraphQLSchema({
    query: QueryType,
    mutation: MutationType
  })
}
