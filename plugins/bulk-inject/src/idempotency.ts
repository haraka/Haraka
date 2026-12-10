import { createHash } from 'node:crypto'
import type { Cancellable, KeyValueStore } from '@haraka/core'

export interface StoredResponse {
  /** SHA-256 of the request body the key was first used with. */
  readonly fingerprint: string
  readonly status: number
  readonly body: unknown
}

export type Claim =
  | { readonly kind: 'new' }
  | { readonly kind: 'done'; readonly response: StoredResponse }
  /** The first request with the key has not finished (or its process died before it did). */
  | { readonly kind: 'busy' }

const hash = (s: string) => createHash('sha256').update(s).digest('hex')

/**
 * Idempotency keys on a `KeyValueStore` shared by every worker: `incr` on the claim key is atomic in each store, so
 * exactly one request with a key runs; the others read its stored response. Both keys live for the window.
 */
export class Idempotency {
  readonly #kv: KeyValueStore
  readonly #windowSeconds: number

  constructor(kv: KeyValueStore, windowMs: number) {
    this.#kv = kv
    this.#windowSeconds = Math.max(1, Math.ceil(windowMs / 1000))
  }

  // scoped by token: two tokens may use the same key, and one cannot read the other's response
  #key = (scope: string, key: string) => `bulk-inject:idem:${hash(`${scope}\n${key}`)}`

  async claim(scope: string, key: string, signal?: Cancellable): Promise<Claim> {
    const k = this.#key(scope, key)
    if ((await this.#kv.incr(`${k}:claim`, 1, this.#windowSeconds, signal)) === 1) return { kind: 'new' }
    const stored = await this.#kv.get(`${k}:response`, signal)
    return stored === null ? { kind: 'busy' } : { kind: 'done', response: JSON.parse(stored) as StoredResponse }
  }

  async finish(scope: string, key: string, response: StoredResponse, signal?: Cancellable): Promise<void> {
    await this.#kv.set(`${this.#key(scope, key)}:response`, JSON.stringify(response), this.#windowSeconds, signal)
  }

  /** Gives the key up before anything was queued (a refused request), so a retry with it runs. */
  async release(scope: string, key: string, signal?: Cancellable): Promise<void> {
    await this.#kv.delete(`${this.#key(scope, key)}:claim`, signal)
  }
}

/** The SHA-256 of a request body, to tell a retry from a different request reusing a key. */
export const fingerprint = (body: string): string => hash(body)
