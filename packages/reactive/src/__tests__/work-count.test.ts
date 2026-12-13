// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { signal, computed, effect, batch } from '../core.js'

// These used to assert wall-clock throughput (ops/sec > N) with ~20% headroom, which failed
// whenever the CPU was shared, e.g. under the parallel `pnpm test` run. They now count the work
// each operation does, which is what keeps the graph fast and does not depend on the machine.
// Throughput numbers live in core.bench.ts (`pnpm --filter @valencets/reactive bench`).
const RUNS = 1_000

describe('work per operation', () => {
  it('signal write notifies a subscriber once per write and nothing after dispose', () => {
    const s = signal(0)
    const runs = { effect: 0, seen: -1 }
    const dispose = effect(() => { runs.effect++; runs.seen = s.value })
    for (let i = 0; i < RUNS; i++) s.value = s.peek() + 1
    dispose()
    for (let i = 0; i < RUNS; i++) s.value = s.peek() + 1
    expect(s.value).toBe(RUNS * 2)
    expect(runs.seen).toBe(RUNS)
    expect(runs.effect).toBe(RUNS + 1)
  })

  it('signal write with no subscribers allocates no notification set', () => {
    const s = signal(0)
    const NativeSet = globalThis.Set
    const made = { n: 0 }
    class CountingSet<T> extends NativeSet<T> {
      constructor (items?: Iterable<T> | null) { super(items); made.n++ }
    }
    globalThis.Set = CountingSet
    for (let i = 0; i < RUNS; i++) s.value = s.peek() + 1
    globalThis.Set = NativeSet
    expect(s.value).toBe(RUNS)
    expect(made.n).toBe(0)
  })

  it('computed read (cached) never re-evaluates while its source is unchanged', () => {
    const s = signal(1)
    const evals = { n: 0 }
    const c = computed(() => { evals.n++; return s.value * 2 })
    for (let i = 0; i < RUNS; i++) expect(c.value).toBe(2)
    expect(evals.n).toBe(1)
  })

  it('signal → computed → effect propagation evaluates each node once per write', () => {
    const s = signal(0)
    const evals = { computed: 0, effect: 0 }
    const c = computed(() => { evals.computed++; return s.value * 2 })
    const seen = { v: -1 }
    const dispose = effect(() => { evals.effect++; seen.v = c.value })
    for (let i = 1; i <= RUNS; i++) s.value = i
    dispose()
    expect(seen.v).toBe(RUNS * 2)
    expect(evals.computed).toBe(RUNS + 1)
    expect(evals.effect).toBe(RUNS + 1)
  })

  it('batch of 10 writes runs the effect and the computed once', () => {
    const sigs = Array.from({ length: 10 }, (_, i) => signal(i))
    const evals = { computed: 0, effect: 0 }
    const sum = computed(() => { evals.computed++; return sigs.reduce((a, s) => a + s.value, 0) })
    const seen = { v: 0 }
    const dispose = effect(() => { evals.effect++; seen.v = sum.value })
    for (let r = 0; r < RUNS; r++) {
      batch(() => { for (let i = 0; i < 10; i++) sigs[i]!.value = sigs[i]!.peek() + 1 })
    }
    dispose()
    expect(seen.v).toBe(45 + RUNS * 10)
    expect(evals.computed).toBe(RUNS + 1)
    expect(evals.effect).toBe(RUNS + 1)
  })

  it('100 computeds fan-out re-evaluates each computed once per root write', () => {
    const root = signal(0)
    const evals = { computed: 0, effect: 0 }
    const cs = Array.from({ length: 100 }, (_, i) => computed(() => { evals.computed++; return root.value + i }))
    const seen = { v: 0 }
    const dispose = effect(() => { evals.effect++; seen.v = cs.reduce((a, c) => a + c.value, 0) })
    for (let i = 1; i <= RUNS; i++) root.value = i
    dispose()
    expect(seen.v).toBe(RUNS * 100 + 4950)
    expect(evals.computed).toBe(100 * (RUNS + 1))
    expect(evals.effect).toBe(RUNS + 1)
  })
})
