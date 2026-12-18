import type { IncomingMessage, ServerResponse } from 'node:http'
import type { StoreState } from '@valencets/store'
import type { StoreHydrator } from './store-wiring.js'

export interface LateStoreReader {
  readonly read: (slug: string, req: IncomingMessage, res: ServerResponse) => Promise<StoreState | null>
  readonly attach: (hydrator: StoreHydrator | undefined) => void
}

// onServer runs before the stores are wired, so the reader handed to it
// forwards to the hydrator once the server attaches one. Requests only
// arrive after listen(), by which point it is attached.
export function createLateStoreReader (): LateStoreReader {
  let hydrator: StoreHydrator | undefined
  return {
    read: async (slug, req, res) => hydrator === undefined ? null : await hydrator.readState(slug, req, res),
    attach: (next) => { hydrator = next }
  }
}
