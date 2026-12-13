import { describe, it, expect, vi, afterEach } from 'vitest'
import { generateSecret } from '../config-template.js'

afterEach(() => { vi.restoreAllMocks() })

describe('generateSecret', () => {
  it('mints CMS_SECRET from the CSPRNG: 32 random bytes as hex', () => {
    const secret = generateSecret()
    expect(secret).toMatch(/^[0-9a-f]{64}$/)
  })

  it('never uses Math.random, which is predictable and signs session tokens here', () => {
    const spy = vi.spyOn(Math, 'random')
    generateSecret()
    expect(spy).not.toHaveBeenCalled()
  })
})
