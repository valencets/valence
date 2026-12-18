import { okAsync } from '@valencets/resultkit'
import type { ResultAsync } from '@valencets/resultkit'
import type { CmsError } from '../schema/types.js'
import type { CollectionConfig } from '../schema/collection.js'
import type { HookData } from './hook-types.js'
import { runHooks } from './hook-runner.js'
import { runFieldHooks } from './field-hook-runner.js'

/**
 * Runs a collection's `beforeValidate` hooks on incoming data: the fields' hooks, then the
 * collection's, so a collection hook sees the values its fields cleaned up. The REST API and the
 * admin call this before they validate and then pass `skipBeforeValidate` to the Local API, so a
 * hook can fill a required field and still runs once per write.
 */
export function runBeforeValidate (
  col: CollectionConfig,
  data: HookData,
  id?: string
): ResultAsync<HookData, CmsError> {
  const collectionHooks = col.hooks?.beforeValidate
  return runFieldHooks('beforeValidate', col.fields, data, id, col.slug)
    .andThen((fieldData) => collectionHooks && collectionHooks.length > 0
      ? runHooks(collectionHooks, { data: fieldData, id, collection: col.slug })
      : okAsync(fieldData))
}
