export type Listener = () => void

/** The smallest observable state cell: the UI subscribes and re-renders on change. */
export class Store<S extends object> {
  #state: S
  readonly #listeners = new Set<Listener>()

  constructor(initial: S) {
    this.#state = initial
  }

  get(): S {
    return this.#state
  }

  set(patch: Partial<S> | ((s: S) => Partial<S>)): void {
    const p = typeof patch === 'function' ? patch(this.#state) : patch
    this.#state = { ...this.#state, ...p }
    for (const l of [...this.#listeners]) l()
  }

  subscribe(listener: Listener): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }
}
