import type { ResultAsync } from '@valencets/resultkit'
import type { CmsError } from '../schema/types.js'
import type { DocumentRow } from '../db/query-builder.js'
import type { SqlValue } from '../db/query-types.js'

/** A value a hook sees or returns: a column value, or the JSON that a group, array, blocks or json field holds. */
export type HookValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly HookValue[]
  | { readonly [key: string]: HookValue }

export interface HookData {
  readonly [key: string]: HookValue
}

/**
 * Database access for `beforeChange` and `afterChange` hooks, bound to the write's transaction:
 * reads see the write's own rows, and writes commit or roll back with it. Drafts are included.
 * Writes through this handle run no hooks, so a hook can use it without calling itself.
 */
export interface HookDb {
  /** One row by id, or null. */
  findByID (collection: string, id: string): ResultAsync<DocumentRow | null, CmsError>
  /** Every row whose fields equal the given values. */
  find (collection: string, where: { readonly [field: string]: SqlValue }): ResultAsync<DocumentRow[], CmsError>
  /** Writes the given columns of one row and returns it. */
  update (collection: string, id: string, data: HookData): ResultAsync<DocumentRow, CmsError>
  /**
   * Locks the collection until the write's transaction ends. Another write that asks for the
   * same lock waits, then reads what this one committed. Take it before reading rows a decision
   * depends on (a tree move), so two writes cannot each decide on what the other is changing.
   * Take it before writing any row, and several collections always in one order, or two writes
   * can deadlock. A Postgres advisory lock (`pg_advisory_xact_lock`).
   */
  lock (collection: string): ResultAsync<void, CmsError>
}

export interface HookArgs {
  readonly data: HookData
  readonly id?: string | undefined
  readonly collection?: string | undefined
  /** Set for `beforeChange` and `afterChange` hooks (collection and field), which run inside the write's transaction. */
  readonly db?: HookDb | undefined
}

export type HookFunction = (args: HookArgs) => HookData | undefined | Promise<HookData | undefined>

export interface CollectionHooks {
  readonly beforeValidate?: readonly HookFunction[] | undefined
  readonly beforeChange?: readonly HookFunction[] | undefined
  readonly afterChange?: readonly HookFunction[] | undefined
  readonly beforeRead?: readonly HookFunction[] | undefined
  readonly afterRead?: readonly HookFunction[] | undefined
  readonly beforeDelete?: readonly HookFunction[] | undefined
  readonly afterDelete?: readonly HookFunction[] | undefined
  readonly beforePublish?: readonly HookFunction[] | undefined
  readonly afterPublish?: readonly HookFunction[] | undefined
  readonly beforeUnpublish?: readonly HookFunction[] | undefined
  readonly afterUnpublish?: readonly HookFunction[] | undefined
}

export interface FieldHooks {
  readonly beforeValidate?: readonly HookFunction[] | undefined
  readonly beforeChange?: readonly HookFunction[] | undefined
  readonly afterChange?: readonly HookFunction[] | undefined
  readonly afterRead?: readonly HookFunction[] | undefined
}
