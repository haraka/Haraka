import type { Cancellable, DnsResolver } from '@haraka/core'
import getDmarcRecord from 'mailauth/lib/dmarc/get-dmarc-record'
import { mailauthResolver } from './resolver.ts'

export type DmarcPolicy = 'none' | 'quarantine' | 'reject'

const POLICIES: readonly string[] = ['none', 'quarantine', 'reject']

/**
 * The policy receivers apply to mail From `domain` that fails DMARC, found by the RFC 9989 tree walk: the domain's own
 * `p`, or the Organizational Domain's `sp` (else `p`) for a subdomain. Null without a record; a DNS failure throws.
 */
export async function dmarcPolicy(domain: string, dns: DnsResolver, signal?: Cancellable): Promise<DmarcPolicy | null> {
  const record = await getDmarcRecord(domain.toLowerCase(), mailauthResolver(dns, signal))
  if (!record) return null
  const tags = getDmarcRecord.getPolicyTags(record)
  const policy = (record.isOrgRecord ? (tags?.sp ?? tags?.p) : tags?.p)?.toLowerCase()
  return policy !== undefined && POLICIES.includes(policy) ? (policy as DmarcPolicy) : null
}
