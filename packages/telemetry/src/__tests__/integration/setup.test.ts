import { describe, it, expect } from 'vitest'
import { createServer } from 'node:net'
import { isPostgresReachable } from './setup.js'

// The readiness check must not depend on host binaries such as pg_isready:
// a machine with Postgres in a container and no libpq tools must still run the suite.
describe('integration setup readiness check', () => {
  it('reports the configured test Postgres as reachable', async () => {
    await expect(isPostgresReachable()).resolves.toBe(true)
  })

  it('reports a port with no Postgres behind it as unreachable', async () => {
    const server = createServer()
    const port = await new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        resolve(typeof address === 'object' && address !== null ? address.port : 0)
      })
    })
    server.close()

    await expect(isPostgresReachable({ host: '127.0.0.1', port })).resolves.toBe(false)
  })
})
