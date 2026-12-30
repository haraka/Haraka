import { visibleToIndependent } from '#admin-ui/dns-visible'
import type { AcmeOrder } from './acme/index.ts'
import type { AcmeManagerLike } from './certificates.ts'
import type { DoctorReport } from './doctor.ts'

/** The client-facing host names of a domain (records.ts: CNAMEs to the client host); each needs the certificate. */
export const serviceHosts = (domain: string): string[] =>
  ['mta-sts', 'autoconfig', 'autodiscover'].map((label) => `${label}.${domain}`)

/** The names with neither a stored certificate nor an order in flight. */
export async function uncovered(acme: AcmeManagerLike, names: readonly string[]): Promise<string[]> {
  const open = acme.orders().filter((o) => o.status === 'pending' || o.status === 'ready')
  const out: string[] = []
  for (const name of names) {
    if (open.some((o) => o.names.includes(name))) continue
    if ((await acme.certStore.lookup(name)) !== null) continue
    out.push(name)
  }
  return out
}

/**
 * A failed name is ordered again only this long after its last order: Let's Encrypt allows 5 failed validations per
 * hostname and hour, and a record that failed validation needs the CA's resolver caches to expire anyway.
 */
export const RETRY_FAILED_MS = 15 * 60_000

/** `waiting`: no certificate and no order yet (its record is not on the name servers, or ACME is off). */
export type HostCertificateStatus = 'waiting' | 'ordering' | 'issued' | 'failed'

export interface HostCertificate {
  readonly name: string
  readonly status: HostCertificateStatus
  /** Why the last order failed. */
  readonly error?: string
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

/** The certificate of each of `domain`'s client host names. */
export async function hostCertificates(acme: AcmeManagerLike, domain: string): Promise<HostCertificate[]> {
  const out: HostCertificate[] = []
  for (const name of serviceHosts(domain)) {
    const order = latestOrder(acme, name)
    if ((await acme.certStore.lookup(name)) !== null) out.push({ name, status: 'issued' })
    else if (order?.status === 'pending' || order?.status === 'ready') out.push({ name, status: 'ordering' })
    else if (order?.status === 'invalid') out.push({ name, status: 'failed', error: order.error as string })
    else out.push({ name, status: 'waiting' })
  }
  return out
}

/**
 * Orders a certificate for the client host names of the report's domain that have none, once their records are on
 * the zone's name servers and an independent resolver shows them (`visibleToIndependent`): the CA asks resolvers, not
 * only the name servers.
 */
export async function orderPublishedHosts(
  acme: AcmeManagerLike,
  report: DoctorReport,
  now: number,
): Promise<readonly AcmeOrder[]> {
  const published = new Set(report.checks.flatMap((c) => (visibleToIndependent(c) ? [c.expected?.name] : [])))
  const names = (await uncovered(acme, serviceHosts(report.domain))).filter((name) => {
    if (!published.has(name)) return false
    const last = latestOrder(acme, name)
    return last?.status !== 'invalid' || now - Date.parse(last.createdAt) >= RETRY_FAILED_MS
  })
  return names.length ? acme.order(names) : []
}
