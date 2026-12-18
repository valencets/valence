import type { CmsConfig } from '@valencets/cms'
import type { CollectionConfig, HookArgs, HookData, HookValue } from '@valencets/cms'

export interface SeoPluginDefaults {
  readonly metaTitleSuffix?: string | undefined
}

export interface SeoPluginOptions {
  readonly collections: readonly string[] | 'all'
  readonly titleField?: string | undefined
  readonly defaults?: SeoPluginDefaults | undefined
}

const META_TITLE_MAX = 60

const SEO_GROUP = {
  type: 'group' as const,
  name: 'seo',
  label: 'SEO',
  fields: [
    { type: 'text' as const, name: 'metaTitle', label: 'Meta Title', maxLength: META_TITLE_MAX },
    { type: 'textarea' as const, name: 'metaDescription', label: 'Meta Description', maxLength: 160 },
    { type: 'text' as const, name: 'ogImage', label: 'OG Image URL' },
    { type: 'boolean' as const, name: 'noIndex', label: 'No Index' }
  ]
}

function shouldTarget (slug: string, collections: readonly string[] | 'all'): boolean {
  if (collections === 'all') return true
  return collections.includes(slug)
}

type SeoGroupValue = { readonly [key: string]: HookValue }

function asGroup (value: HookValue): SeoGroupValue | null {
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) return null
  return value as SeoGroupValue
}

function isBlank (value: HookValue): boolean {
  return value === undefined || value === null || value === ''
}

/**
 * Fills `seo.metaTitle` from the title field when it is empty. The seo group is one JSONB
 * column written whole, so an update that sends no seo group is left alone: building one
 * from the title would replace the description and the rest of the stored group.
 */
function makeAutoTitleHook (titleField: string, suffix: string) {
  return async (args: HookArgs): Promise<HookData | undefined> => {
    const sentSeo = asGroup(args.data.seo)
    const isCreate = args.id === undefined
    if (sentSeo === null && !isCreate) return args.data
    if (sentSeo !== null && !isBlank(sentSeo.metaTitle)) return args.data
    const rawTitle = args.data[titleField]
    if (isBlank(rawTitle) || typeof rawTitle === 'object') return args.data
    // The field's maxLength is checked before the hooks run, so the hook keeps to it itself
    const metaTitle = (String(rawTitle) + suffix).slice(0, META_TITLE_MAX)
    return { ...args.data, seo: { ...sentSeo, metaTitle } }
  }
}

function injectSeoIntoCollection (col: CollectionConfig, opts: SeoPluginOptions): CollectionConfig {
  if (!shouldTarget(col.slug, opts.collections)) return col
  // Idempotency guard: skip if seo group already injected
  if (col.fields.some(f => f.name === 'seo')) return col

  const titleField = opts.titleField
  const suffix = opts.defaults?.metaTitleSuffix ?? ''

  const existingBeforeChange = col.hooks?.beforeChange ?? []
  const autoTitleHooks = titleField !== undefined
    ? [makeAutoTitleHook(titleField, suffix)]
    : []

  const beforeChange = [...existingBeforeChange, ...autoTitleHooks]

  return {
    ...col,
    fields: [...col.fields, SEO_GROUP],
    hooks: {
      ...col.hooks,
      beforeChange: beforeChange.length > 0 ? beforeChange : undefined
    }
  }
}

export function seoPlugin (opts: SeoPluginOptions): (config: CmsConfig) => CmsConfig {
  return (config) => ({
    ...config,
    collections: config.collections.map(col => injectSeoIntoCollection(col, opts))
  })
}
