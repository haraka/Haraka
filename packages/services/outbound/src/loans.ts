/** One limit a loan counts against: `key` names it (a path or a site), `size` is its number of connections. */
export interface LoanLimit {
  readonly key: string
  readonly size: number
}

interface Waiting<O> {
  readonly owner: O
  readonly id: number
  readonly limits: readonly LoanLimit[]
  readonly grant: () => void
}

/**
 * Connections of the limits too small to give every worker of a host a part, lent one at a time. With the file queue
 * each worker delivers only its own items, so a worker without a part of a limit could not deliver them at all; a loan
 * counts against every limit it names, so the host keeps to each. Requests are granted in arrival order, each as soon
 * as all its limits have room.
 */
export class ConnectionLoans<O> {
  readonly #lent = new Map<string, number>()
  readonly #held = new Map<O, Map<number, readonly LoanLimit[]>>()
  #waiting: Waiting<O>[] = []

  borrow(owner: O, id: number, limits: readonly LoanLimit[], grant: () => void): void {
    this.#waiting.push({ owner, id, limits, grant })
    this.#grantWaiting()
  }

  repay(owner: O, id: number): void {
    const limits = this.#held.get(owner)?.get(id)
    if (!limits) return
    this.#held.get(owner)?.delete(id)
    for (const { key } of limits) this.#lent.set(key, (this.#lent.get(key) as number) - 1)
    this.#grantWaiting()
  }

  /** The owner is gone (a worker exited): its loans come back and its requests are dropped. */
  gone(owner: O): void {
    this.#waiting = this.#waiting.filter((w) => w.owner !== owner)
    for (const id of [...(this.#held.get(owner)?.keys() ?? [])]) this.repay(owner, id)
    this.#held.delete(owner)
  }

  #grantWaiting(): void {
    const fits = (w: Waiting<O>) => w.limits.every(({ key, size }) => (this.#lent.get(key) ?? 0) < size)
    const granted = this.#waiting.filter(fits)
    for (const w of granted) {
      if (!fits(w)) continue
      for (const { key } of w.limits) this.#lent.set(key, (this.#lent.get(key) ?? 0) + 1)
      const held = this.#held.get(w.owner) ?? new Map()
      held.set(w.id, w.limits)
      this.#held.set(w.owner, held)
      this.#waiting = this.#waiting.filter((x) => x !== w)
      w.grant()
    }
  }
}
