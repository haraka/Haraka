import type { Timers } from '../../../src/webmail/state/compose.ts'

/** Timers the test fires by hand. */
export class ManualTimers implements Timers {
  readonly pending = new Map<number, { fn: () => void; ms: number }>()
  #id = 0
  set(fn: () => void, ms: number): unknown {
    this.#id += 1
    this.pending.set(this.#id, { fn, ms })
    return this.#id
  }
  clear(h: unknown): void {
    this.pending.delete(h as number)
  }
  fire(ms: number): void {
    for (const [id, t] of [...this.pending]) {
      if (t.ms !== ms) continue
      this.pending.delete(id)
      t.fn()
    }
  }
}
