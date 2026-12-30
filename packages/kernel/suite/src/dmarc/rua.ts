import type { Cancellable, DnsResolver } from 'haraka/core'
import { addressKey } from 'haraka/idna/display'

/**
 * The `mailto:` addresses of the `rua` tag of a DMARC record (RFC 7489 §6.3): lower case, without a `!` size limit
 * (§6.2) or `?` header fields, percent-decoded (RFC 6068). Null when the records do not hold exactly one `v=DMARC1`.
 */
export function ruaAddresses(records: readonly string[]): string[] | null {
  const dmarc = records.filter((r) => /^\s*v=DMARC1\s*(;|$)/i.test(r))
  if (dmarc.length !== 1) return null
  const out: string[] = []
  for (const tag of (dmarc[0] as string).split(';')) {
    const eq = tag.indexOf('=')
    if (eq < 0 || tag.slice(0, eq).trim().toLowerCase() !== 'rua') continue
    for (const uri of tag.slice(eq + 1).split(',')) {
      const t = uri.trim()
      if (t.slice(0, 7).toLowerCase() !== 'mailto:') continue
      let address = t.slice(7).replace(/![0-9]+[kmgt]?$/i, '')
      const query = address.indexOf('?')
      if (query >= 0) address = address.slice(0, query)
      try {
        address = decodeURIComponent(address)
      } catch {
        continue
      }
      address = addressKey(address.trim())
      if (address.includes('@')) out.push(address)
    }
  }
  return out
}

/** A record's TTL in the cache is at least this, so a zero TTL does not look the record up on every report. */
const MIN_TTL_MS = 60_000
const MAX_TTL_MS = 86_400_000
/** How long a domain without a usable record, or a failed lookup with nothing cached, is not looked up again. */
const NEGATIVE_MS = 300_000
const FAILED_MS = 30_000

interface Entry {
  readonly addresses: readonly string[]
  readonly expires: number
}

export interface RuaLookup {
  /** The `rua` mailto addresses of `_dmarc.<domain>`. */
  lookup(domain: string, signal?: Cancellable): Promise<readonly string[]>
}

/**
 * Reads `_dmarc.<domain>` through the resolver and keeps the answer for the record's TTL (an absent record for five
 * minutes). When a lookup fails the last good answer stays in use.
 */
export function createRuaLookup(dns: () => DnsResolver, now: () => number = Date.now): RuaLookup {
  const cache = new Map<string, Entry>()
  return {
    async lookup(domain, signal) {
      const key = addressKey(domain)
      const cached = cache.get(key)
      if (cached && cached.expires > now()) return cached.addresses
      try {
        const answer = await dns().resolve(`_dmarc.${key}`, 'TXT', signal)
        const addresses = answer.nxdomain ? null : ruaAddresses(answer.records)
        const ttl = addresses ? Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, answer.ttl * 1000)) : NEGATIVE_MS
        cache.set(key, { addresses: addresses ?? [], expires: now() + ttl })
        return addresses ?? []
      } catch {
        signal?.throwIfAborted()
        cache.set(key, { addresses: cached?.addresses ?? [], expires: now() + FAILED_MS })
        return cached?.addresses ?? []
      }
    },
  }
}
