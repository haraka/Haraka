/** The server's clock in tests: real time until `freeze` stops it at one instant; `run` restarts it. */
export class TestClock {
  #frozen: number | null = null

  now(): number {
    return this.#frozen ?? Date.now()
  }

  monotonic(): number {
    return performance.now()
  }

  freeze(at: number): void {
    this.#frozen = at
  }

  run(): void {
    this.#frozen = null
  }
}
