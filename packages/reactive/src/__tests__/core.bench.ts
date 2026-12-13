// @vitest-environment node
import { describe, bench } from 'vitest'
import { signal, computed, effect, batch } from '../core.js'

// Throughput numbers for humans, run with `pnpm --filter @valencets/reactive bench`.
// They are not part of `pnpm test`: wall-clock limits fail on a busy machine. The
// deterministic work counts that guard the same paths are in work-count.test.ts.
describe('reactive core throughput', () => {
  const s = signal(0)
  bench('signal write+read', () => {
    s.value = s.peek() + 1
  })

  const cs = signal(1)
  const cached = computed(() => cs.value * 2)
  const readSink = { v: 0 }
  bench('computed read (cached)', () => {
    readSink.v = cached.value
  })

  const ps = signal(0)
  const pc = computed(() => ps.value * 2)
  const propagateSink = { v: 0 }
  effect(() => { propagateSink.v = pc.value })
  bench('signal → computed → effect propagation', () => {
    ps.value = ps.peek() + 1
  })

  const sigs = Array.from({ length: 10 }, (_, i) => signal(i))
  const sum = computed(() => sigs.reduce((a, x) => a + x.value, 0))
  const batchSink = { v: 0 }
  effect(() => { batchSink.v = sum.value })
  bench('batch 10 writes → 1 effect', () => {
    batch(() => { for (let i = 0; i < 10; i++) sigs[i]!.value = sigs[i]!.peek() + 1 })
  })

  const root = signal(0)
  const fan = Array.from({ length: 100 }, (_, i) => computed(() => root.value + i))
  const fanSink = { v: 0 }
  effect(() => { fanSink.v = fan.reduce((a, c) => a + c.value, 0) })
  bench('100 computeds fan-out', () => {
    root.value = root.peek() + 1
  })
})
