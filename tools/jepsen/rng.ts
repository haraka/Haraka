/**
 * A seeded generator (xoshiro128**, state from splitmix32): the same seed gives the same payloads and the same nemesis
 * schedule. Timing on the machine stays nondeterministic, so a seed reproduces the inputs, not the interleaving.
 */
export class Rng {
  readonly #seed: number
  #a = 0
  #b = 0
  #c = 0
  #d = 0

  constructor(seed: number) {
    this.#seed = seed >>> 0
    let x = this.#seed
    const mix = () => {
      x = (x + 0x9e3779b9) >>> 0
      let z = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0
      z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0
      return (z ^ (z >>> 16)) >>> 0
    }
    this.#a = mix()
    this.#b = mix()
    this.#c = mix()
    this.#d = mix()
  }

  /** A float in [0, 1). */
  next(): number {
    const rotl = (v: number, k: number) => ((v << k) | (v >>> (32 - k))) >>> 0
    const result = Math.imul(rotl(Math.imul(this.#b, 5) >>> 0, 7), 9) >>> 0
    const t = (this.#b << 9) >>> 0
    this.#c = (this.#c ^ this.#a) >>> 0
    this.#d = (this.#d ^ this.#b) >>> 0
    this.#b = (this.#b ^ this.#c) >>> 0
    this.#a = (this.#a ^ this.#d) >>> 0
    this.#c = (this.#c ^ t) >>> 0
    this.#d = rotl(this.#d, 11)
    return result / 2 ** 32
  }

  /** An integer in [lo, hi). */
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.next() * (hi - lo))
  }

  chance(p: number): boolean {
    return this.next() < p
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length)] as T
  }

  /**
   * A generator derived from the seed and `label` only, so a worker's stream does not depend on how many numbers
   * the others drew or in which order.
   */
  fork(label: string): Rng {
    let h = 2166136261 ^ this.#seed
    for (const c of label) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0
    return new Rng(h)
  }

  bytes(n: number): Buffer {
    const out = Buffer.alloc(n)
    for (let i = 0; i < n; i++) out[i] = this.int(0, 256)
    return out
  }
}
