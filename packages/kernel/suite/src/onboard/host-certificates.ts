import type { Cancellable, Logger } from 'haraka/core'
import type { AcmeFailure, AcmeOrder } from './acme/index.ts'
import type { AcmeManagerLike } from './certificates.ts'
import type { NameCheck } from './name-check.ts'

/** The client-facing host names of a domain (records.ts: CNAMEs to the client host); each needs the certificate. */
export const serviceHosts = (domain: string): string[] =>
  ['mta-sts', 'autoconfig', 'autodiscover'].map((label) => `${label}.${domain}`)

const open = (acme: Pick<AcmeManagerLike, 'orders'>, name: string): boolean =>
  acme.orders().some((o) => (o.status === 'pending' || o.status === 'ready') && o.names.includes(name))

/** The names with neither a stored certificate nor an order in flight. */
export async function uncovered(acme: AcmeManagerLike, names: readonly string[]): Promise<string[]> {
  const out: string[] = []
  for (const name of names) {
    if (open(acme, name)) continue
    if ((await acme.certStore.lookup(name)) !== null) continue
    out.push(name)
  }
  return out
}

const latestOrder = (acme: Pick<AcmeManagerLike, 'orders'>, name: string): AcmeOrder | undefined =>
  acme
    .orders()
    .filter((o) => o.names.includes(name))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]

/** The orders that failed and that no later order replaced for any of their names; a retry clears them. */
export function failedOrders(acme: Pick<AcmeManagerLike, 'orders'>): readonly AcmeOrder[] {
  return acme.orders().filter((o) => o.status === 'invalid' && o.names.some((n) => latestOrder(acme, n)?.id === o.id))
}

/**
 * `waiting`: no certificate and no order yet (the name does not resolve yet, a failed order awaits its next attempt,
 * or ACME is off). `failed`: the last order failed; `retryAt` says when the server tries again.
 */
export type HostCertificateStatus = 'waiting' | 'ordering' | 'issued' | 'failed'

export interface HostCertificate {
  readonly name: string
  readonly status: HostCertificateStatus
  /** The CA's error for the last failed order, as it came. */
  readonly error?: string
  /** The ACME error name of that failure (`dns`, `connection`, `rateLimited`, …). */
  readonly problem?: string
  /** When the server orders again by itself (ISO). */
  readonly retryAt?: string
}

/**
 * The certificate of each of `domain`'s client host names. A failure that ended before `since` (the last publish)
 * predates the records now in DNS: that name is `waiting`.
 */
export async function hostCertificates(acme: AcmeManagerLike, domain: string, since = 0): Promise<HostCertificate[]> {
  const out: HostCertificate[] = []
  for (const name of serviceHosts(domain)) {
    const failure = acme.failure(name)
    if ((await acme.certStore.lookup(name)) !== null) out.push({ name, status: 'issued' })
    else if (open(acme, name)) out.push({ name, status: 'ordering' })
    else if (failure) out.push(failed(name, failure, since))
    else out.push({ name, status: 'waiting' })
  }
  return out
}

function failed(name: string, f: AcmeFailure, since: number): HostCertificate {
  const retryAt = new Date(f.retryAt).toISOString()
  if (f.at < since) return { name, status: 'waiting', retryAt }
  return { name, status: 'failed', error: f.error, ...(f.problem ? { problem: f.problem } : {}), retryAt }
}

/** While an order runs, the DNS check looks again this soon to learn how it ended. */
const ORDER_POLL_MS = 30_000

export interface CertificateOrders {
  /**
   * Orders a certificate for the names among `names` that have none, no order in flight and no failed order awaiting
   * its next attempt, once each resolves through the zone's name servers and an independent resolver.
   */
  sweep(names: readonly string[], signal?: Cancellable): Promise<void>
  /** Milliseconds until a look at `names` may order one of them, or end an order's wait; undefined when none will. */
  nextLook(names: readonly string[]): number | undefined
}

export interface CertificateOrdersOptions {
  readonly acme: AcmeManagerLike
  readonly resolving: NameCheck
  readonly now: () => number
  readonly log: Pick<Logger, 'info' | 'debug'>
}

export function certificateOrders(o: CertificateOrdersOptions): CertificateOrders {
  // sweeps are one at a time: a second one must see the order the first started
  let turn: Promise<unknown> = Promise.resolve()

  async function sweepNow(names: readonly string[], signal?: Cancellable): Promise<void> {
    const now = o.now()
    const due = (await uncovered(o.acme, names)).filter((n) => (o.acme.failure(n)?.retryAt ?? 0) <= now)
    if (due.length === 0) return
    const ready = await o.resolving(due, signal)
    const waiting = due.filter((n) => !ready.has(n))
    if (waiting.length) o.log.debug(`acme: not ordering yet, not in DNS: ${waiting.join(', ')}`)
    const toOrder = due.filter((n) => ready.has(n))
    if (toOrder.length === 0) return
    // more names than one certificate holds: one order per chunk (AcmeManager.order)
    for (const order of await o.acme.order(toOrder))
      o.log.info(`acme: ordered a certificate for ${order.names.join(', ')} (${order.id})`)
  }

  return {
    sweep(names, signal) {
      const run = turn.then(() => sweepNow(names, signal))
      turn = run.catch(() => {})
      return run
    },
    nextLook(names) {
      const now = o.now()
      const looks = names.flatMap((n) => {
        if (open(o.acme, n)) return [ORDER_POLL_MS]
        const retryAt = o.acme.failure(n)?.retryAt
        return retryAt !== undefined && retryAt > now ? [retryAt - now] : []
      })
      return looks.length ? Math.min(...looks) : undefined
    },
  }
}
