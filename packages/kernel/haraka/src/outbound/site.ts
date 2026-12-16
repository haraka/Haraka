import type { Cancellable, DnsResolver, MxRecord } from '#core'
import type { Destination } from '#queue'
import { untilAborted } from './abort.ts'
import { addressLiteral } from './mx.ts'
import { type DomainRule, type Policy, type Shaping, type SiteRule, siteForMx } from './shaping.ts'

/**
 * An MX site: the hosts a destination's mail actually goes to. Every Google Workspace domain shares Google's MX hosts,
 * so limits that a provider enforces per sending IP are kept per site, never per recipient domain.
 * - a provider site from the rules (`google`), when one of the MX hosts matches its rule;
 * - else `mx:<hosts>`, the sorted MX host set, so domains with the same MX hosts share one site;
 * - `domain:<name>` for a domain whose rule says `mx_rollup: false`, an address literal, or a failed lookup;
 * - `relay:<host>:<port>` for a smarthost.
 */
export interface Site {
  readonly id: string
  /** The rules for this site; null: the defaults only. */
  readonly policy: Policy | null
  /** A provider site's rule, whose MX patterns tell its own hosts from the others in a domain's MX set. */
  readonly provider?: SiteRule
}

interface Cached {
  readonly id: string
  /** A domain's own site: its rule, or null. Rollup sites: the provider rule, combined with a rollup rule on read. */
  readonly policy: Policy | null
  readonly rollup: boolean
  readonly provider?: SiteRule
  readonly expiresAt: number
}

export interface SiteResolverOptions {
  readonly dns: DnsResolver
  readonly shaping: () => Shaping
  readonly now: () => number
  /** Domains kept; the least recently used goes first. */
  readonly max?: number
}

const MIN_TTL_MS = 60_000
const MAX_TTL_MS = 3_600_000

/** A rollup domain's rule on top of the provider site's rule it resolved to. */
function combine(a: Policy | null, b: Policy | null): Policy | null {
  if (!a || !b) return a ?? b
  const sources = new Map(a.sources)
  for (const [k, v] of b.sources) sources.set(k, { ...sources.get(k), ...v })
  return { limits: { ...a.limits, ...b.limits }, sources, automation: [...b.automation, ...a.automation] }
}

export const relaySite = (relay: { readonly host: string; readonly port: number }): Site => ({
  id: `relay:${relay.host.toLowerCase()}:${relay.port}`,
  policy: null,
})

/** Domain → site, cached for the MX record's TTL (clamped to 1 min – 1 h). */
export class SiteResolver {
  readonly #o: SiteResolverOptions
  readonly #cache = new Map<string, Cached>()
  readonly #pending = new Map<string, Promise<Site>>()
  /** `mx:` sites a rollup domain rule resolved to. */
  readonly #rollups = new Map<string, DomainRule>()

  constructor(o: SiteResolverOptions) {
    this.#o = o
  }

  get size(): number {
    return this.#cache.size
  }

  /** Forgets every site, for new rules; rollup domains are looked up again in the background. */
  reset(): void {
    this.#cache.clear()
    this.#rollups.clear()
    for (const rule of this.#o.shaping().domains.values()) {
      if (rule.rollup) void this.#lookup(rule.name)
    }
  }

  /** The site of `d` when it is known now; `resolve` otherwise. */
  peek(d: Destination): Site | undefined {
    if (d.relay) return relaySite(d.relay)
    const domain = d.domain.toLowerCase()
    const hit = this.#cache.get(domain)
    if (!hit || hit.expiresAt <= this.#o.now()) return undefined
    this.#cache.delete(domain)
    this.#cache.set(domain, hit)
    return this.#bound(hit)
  }

  async resolve(d: Destination, signal?: Cancellable): Promise<Site> {
    return this.peek(d) ?? untilAborted(this.#lookup(d.domain.toLowerCase()), signal)
  }

  /** A rollup domain resolved after this entry was cached may since have claimed its site. */
  #bound(c: Cached): Site {
    const policy = c.rollup ? combine(c.policy, this.#rollups.get(c.id) ?? null) : c.policy
    return { id: c.id, policy, ...(c.provider && { provider: c.provider }) }
  }

  /** Shared by every caller of the domain: no caller's signal ends it, or caches that abort as the domain's site. */
  #lookup(domain: string): Promise<Site> {
    const pending = this.#pending.get(domain)
    if (pending) return pending
    const p = this.#fetch(domain).finally(() => this.#pending.delete(domain))
    this.#pending.set(domain, p)
    return p
  }

  async #fetch(domain: string): Promise<Site> {
    const shaping = this.#o.shaping()
    const rule = shaping.domains.get(domain) ?? null
    const own = (ttlMs: number) => this.#store(domain, { id: `domain:${domain}`, policy: rule, rollup: false }, ttlMs)
    if ((rule && !rule.rollup) || addressLiteral(domain)) return own(MAX_TTL_MS)
    let records: readonly MxRecord[]
    let ttlMs: number
    try {
      const answer = await this.#o.dns.resolve(domain, 'MX')
      records = answer.records
      ttlMs = Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, answer.ttl * 1000))
    } catch {
      // delivery reports the DNS failure itself; the domain waits alone until it resolves
      return own(MIN_TTL_MS)
    }
    const mx = [...new Set(records.map((r) => r.exchange.replace(/\.$/, '').toLowerCase()).filter(Boolean))].sort()
    if (mx.length === 0) return own(ttlMs)
    const provider = siteForMx(shaping, mx)
    const id = provider ? provider.name : `mx:${mx.join(',')}`
    if (rule) this.#rollups.set(id, rule)
    return this.#store(domain, { id, policy: provider, rollup: true, ...(provider && { provider }) }, ttlMs)
  }

  #store(domain: string, c: Omit<Cached, 'expiresAt'>, ttlMs: number): Site {
    const entry = { ...c, expiresAt: this.#o.now() + ttlMs }
    this.#cache.delete(domain)
    this.#cache.set(domain, entry)
    const max = this.#o.max ?? 50_000
    while (this.#cache.size > max) this.#cache.delete(this.#cache.keys().next().value as string)
    return this.#bound(entry)
  }

  /** The rules of a cached site, for the admin view. */
  policyOf(id: string): Policy | null {
    for (const c of this.#cache.values()) if (c.id === id) return this.#bound(c).policy
    return null
  }

  /** Cached domains of each site, for the admin view. */
  domains(): ReadonlyMap<string, readonly string[]> {
    const out = new Map<string, string[]>()
    for (const [domain, c] of this.#cache) {
      const list = out.get(c.id) ?? []
      list.push(domain)
      out.set(c.id, list)
    }
    return out
  }
}
