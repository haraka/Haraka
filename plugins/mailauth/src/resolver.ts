import type { Cancellable, DnsRecordType, DnsResolver } from '@haraka/core'

import type { DNSResolver } from 'mailauth'

/** mailauth's resolver shape: Node `dns.resolve(name, type)`, failing with Node's error codes. */
export type MailauthResolver = DNSResolver

const nodeError = (code: string, name: string, type: string) =>
  Object.assign(new Error(`${code} ${type} ${name}`), { code, hostname: name })

const CODES: Readonly<Record<string, string>> = { DNS_TIMEOUT: 'ETIMEOUT', DNS_REFUSED: 'EREFUSED' }

/**
 * Adapts the core DNS service to what mailauth expects: NXDOMAIN is `ENOTFOUND`, an empty answer `ENODATA`, TXT
 * answers are lists of chunks, and every other failure keeps its temporary nature (`ETIMEOUT`, `ESERVFAIL`).
 */
export function mailauthResolver(dns: DnsResolver, signal?: Cancellable): MailauthResolver {
  return async (name, type) => {
    let answer: Awaited<ReturnType<DnsResolver['resolve']>>
    try {
      answer = await dns.resolve(name, type as DnsRecordType, signal)
    } catch (err) {
      throw nodeError(CODES[(err as { code?: string }).code ?? ''] ?? 'ESERVFAIL', name, type)
    }
    if (answer.nxdomain) throw nodeError('ENOTFOUND', name, type)
    if (answer.records.length === 0) throw nodeError('ENODATA', name, type)
    // MX and other answers are objects; mailauth's declared type only lists the TXT/A shapes
    return (type === 'TXT' ? answer.records.map((r) => [r]) : [...answer.records]) as string[]
  }
}
