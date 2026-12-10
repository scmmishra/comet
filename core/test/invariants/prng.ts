export interface Rng {
  next(): number
  int(min: number, max: number): number
  bool(probability?: number): boolean
  pick<T>(values: readonly T[]): T
}

/** Deterministic 32-bit PRNG (Mulberry32) so property-based failures reproduce identically from seed. */
export function createRng(seed: number): Rng {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int(min, max) {
      return min + Math.floor(next() * (max - min + 1))
    },
    bool(probability = 0.5) {
      return next() < probability
    },
    pick<T>(values: readonly T[]): T {
      if (!values.length) throw new Error("Cannot pick from an empty array.")
      return values[Math.floor(next() * values.length)]!
    },
  }
}
