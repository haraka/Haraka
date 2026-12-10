import type { Address } from '@haraka/core'
import { Address as EmailAddress } from '@haraka/email-address'

/** A target the `rcpt` hooks check, without the plugins that expanded it to itself. */
export interface Target {
  readonly address: Address
  readonly skip?: ReadonlySet<string>
}

// the domain's case doesn't make two mailboxes
const keyOf = (a: Address) => `${a.user}@${String(a.host).toLowerCase()}`

/**
 * A copy, so a lane core writes on a target never lands on an Address the plugin keeps. A plugin's Address can be
 * another copy of the class (ESM vs CJS, an older @haraka/email-address), so the shape counts; null: not an address.
 */
function copy(a: unknown): Address | null {
  const shape = a as { original?: unknown; host?: unknown } | null
  if (typeof shape?.original !== 'string' || typeof shape.host !== 'string') return null
  try {
    return new EmailAddress(shape as never) as unknown as Address
  } catch {
    return null
  }
}

/** Whether two addresses name one mailbox. */
export const sameMailbox = (a: Address, b: Address): boolean => keyOf(a) === keyOf(b)

/**
 * One recipient's expansion into targets (haraka/Haraka#3710): a target that expands is expanded in its place, an
 * address seen before is skipped so a loop ends, and one the message already has counts as accepted.
 */
export class Expansion {
  readonly #seen = new Set<string>()
  readonly #accepted: ReadonlySet<string>
  readonly #pending: Target[] = []
  readonly #max: number
  #queued = 0
  /** A target was a recipient the message already had. */
  covered = false

  constructor(earlier: readonly Address[], max: number) {
    this.#accepted = new Set(earlier.map(keyOf))
    this.#max = max
  }

  /** Queues `current`'s targets ahead of the rest; returns why the expansion is refused (451). */
  expand(current: Target, targets: readonly unknown[], by: string): string | undefined {
    const copies = targets.map(copy)
    if (copies.includes(null)) return `${by} answered with an invalid target`
    const key = keyOf(current.address)
    this.#seen.add(key)
    const next: Target[] = []
    for (const target of copies as Address[]) {
      const k = keyOf(target)
      if (this.#accepted.has(k)) {
        this.covered = true
      } else if (k === key && !next.some((n) => n.skip)) {
        // an alias that includes itself keeps the mailbox: the plugins that expanded it don't see it again
        next.push({ address: target, skip: new Set([...(current.skip ?? []), by]) })
      } else if (!this.#seen.has(k)) {
        this.#seen.add(k)
        next.push({ address: target })
      }
    }
    this.#queued += next.length
    if (this.#queued > this.#max) return `expands to more than ${this.#max} targets`
    this.#pending.unshift(...next)
  }

  next(): Target | undefined {
    return this.#pending.shift()
  }
}
