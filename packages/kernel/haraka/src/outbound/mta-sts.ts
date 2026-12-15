import https from 'node:https'
import type net from 'node:net'
import tls from 'node:tls'
import type { Cancellable, Clock, DnsResolver, KeyValueStore } from '#core'
import { publicOnly } from '#core/public-net'
import { untilAborted } from './abort.ts'
import type { TlsFailureType } from '#queue'

/** RFC 8461 §3.2. `mx` patterns are lower-case; `*.` matches exactly one leftmost label. */
export interface StsPolicy {
  readonly id: string
  readonly mode: 'enforce' | 'testing' | 'none'
  readonly mx: readonly string[]
  /** Seconds. */
  readonly maxAge: number
  readonly fetchedAt: number
  /** The policy file's lines, for TLS-RPT `policy-string`. */
  readonly text: readonly string[]
}

/** The `_mta-sts` TXT record's id; null when there is no valid record (RFC 8461 §3.1: several count as none). */
export function parseStsRecord(records: readonly string[]): string | null {
  const sts = records.filter((r) => /^v=STSv1\s*(;|$)/.test(r))
  if (sts.length !== 1) return null
  for (const field of (sts[0] as string).split(';')) {
    const [k = '', v = ''] = field.split('=').map((s) => s.trim())
    if (k === 'id' && /^[A-Za-z0-9]{1,32}$/.test(v)) return v
  }
  return null
}

/** RFC 8461 §3.2 caps max_age at one year. */
export const MAX_AGE_LIMIT = 31_557_600

export function parseStsPolicy(text: string): Omit<StsPolicy, 'id' | 'fetchedAt'> | { readonly error: string } {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '')
  const values = new Map<string, string[]>()
  for (const line of lines) {
    const colon = line.indexOf(':')
    if (colon < 1) return { error: `bad line '${line}'` }
    const key = line.slice(0, colon).trim()
    const list = values.get(key) ?? []
    list.push(line.slice(colon + 1).trim())
    values.set(key, list)
  }
  for (const key of ['version', 'mode', 'max_age'] as const) {
    if ((values.get(key)?.length ?? 0) > 1) return { error: `duplicate ${key}` }
  }
  if (values.get('version')?.[0] !== 'STSv1') return { error: 'version is not STSv1' }
  const mode = values.get('mode')?.[0]
  if (mode !== 'enforce' && mode !== 'testing' && mode !== 'none') return { error: `bad mode '${mode}'` }
  const age = values.get('max_age')?.[0] ?? ''
  if (!/^\d{1,10}$/.test(age)) return { error: `bad max_age '${age}'` }
  const mx = (values.get('mx') ?? []).map((m) => m.toLowerCase())
  if (mode !== 'none' && mx.length === 0) return { error: 'no mx' }
  return { mode, mx, maxAge: Math.min(Number(age), MAX_AGE_LIMIT), text: lines }
}

/** RFC 8461 §4.1: a pattern `*.example.com` matches `mx.example.com`, not `a.b.example.com` or `example.com`. */
export function mxMatches(patterns: readonly string[], host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '')
  return patterns.some((p) => {
    if (!p.startsWith('*.')) return p === h
    const dot = h.indexOf('.')
    return dot > 0 && h.slice(dot + 1) === p.slice(2)
  })
}

/** Fetches `https://mta-sts.<domain>/.well-known/mta-sts.txt`; resolves to the body, or rejects. */
export type StsFetch = (domain: string, signal: AbortSignal) => Promise<string>

export interface HttpsFetchOptions {
  readonly dns: DnsResolver
  /** Extra trusted CAs (tests, private PKI); the system roots are kept. */
  readonly ca?: readonly (string | Uint8Array)[]
  /** Only for tests: RFC 8461 fixes 443. */
  readonly port?: number
  /** Non-public addresses the policy host may have (tests); others are refused: the domain is the recipient's. */
  readonly allow?: net.BlockList
  readonly maxBytes?: number
}

/**
 * The default policy fetch: HTTPS with a verified certificate for `mta-sts.<domain>`, no redirects (§3.3), a
 * text/plain body of at most 64 KiB. The host is resolved through the DNS service, so tests and split-horizon
 * resolvers apply here too.
 */
export function httpsStsFetch(opts: HttpsFetchOptions): StsFetch {
  const maxBytes = opts.maxBytes ?? 65_536
  // Node asks with `all: true` (autoSelectFamily, the default since Node 20) and tries the addresses in order
  const lookup: net.LookupFunction = (hostname, _options, cb) => {
    Promise.all([
      opts.dns.resolve(hostname, 'A').then(
        (a) => a.records.map((ip) => ({ address: ip, family: 4 })),
        () => [],
      ),
      opts.dns.resolve(hostname, 'AAAA').then(
        (a) => a.records.map((ip) => ({ address: ip, family: 6 })),
        () => [],
      ),
    ]).then(([v4, v6]) => {
      const all = [...v4, ...v6]
      if (all.length === 0) cb(Object.assign(new Error(`no address for ${hostname}`), { code: 'ENOTFOUND' }), '', 4)
      else {
        let usable: typeof all
        try {
          usable = publicOnly(hostname, all, opts.allow)
        } catch (err) {
          return cb(err as Error, '', 4)
        }
        ;(cb as unknown as (e: null, a: typeof all) => void)(null, usable)
      }
    })
  }
  return (domain, signal) =>
    new Promise((resolve, reject) => {
      const host = `mta-sts.${domain}`
      const req = https.get(
        {
          host,
          servername: host,
          port: opts.port ?? 443,
          path: '/.well-known/mta-sts.txt',
          lookup,
          signal,
          ...(opts.ca && { ca: [...tls.rootCertificates, ...opts.ca] as (string | Buffer)[] }),
          agent: false,
        },
        (res) => {
          const type = String(res.headers['content-type'] ?? '')
          if (res.statusCode !== 200) {
            res.resume()
            return reject(new Error(`HTTP ${res.statusCode}`))
          }
          if (!/^text\/plain\b/i.test(type)) {
            res.resume()
            return reject(new Error(`content-type '${type}'`))
          }
          const chunks: Buffer[] = []
          let size = 0
          res.on('data', (c: Buffer) => {
            size += c.length
            if (size > maxBytes) {
              req.destroy(new Error('policy larger than 64 KiB'))
              return
            }
            chunks.push(c)
          })
          res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
          res.on('error', reject)
        },
      )
      req.on('error', reject)
    })
}

export interface StsCache {
  get(domain: string, signal?: Cancellable): Promise<StsPolicy | null>
  set(domain: string, policy: StsPolicy, signal?: Cancellable): Promise<void>
}

/** Upper bound on cached domains in the in-process MTA-STS cache to prevent OOM under random recipient floods. */
export const DEFAULT_STS_CACHE_ENTRIES = 10_000

export function memoryStsCache(maxEntries = DEFAULT_STS_CACHE_ENTRIES): StsCache {
  const map = new Map<string, StsPolicy>()
  return {
    get: async (domain) => {
      const policy = map.get(domain)
      if (!policy) return null
      map.delete(domain)
      map.set(domain, policy)
      return policy
    },
    set: async (domain, policy) => {
      map.delete(domain)
      while (map.size >= maxEntries) {
        const oldest = map.keys().next().value as string
        map.delete(oldest)
      }
      map.set(domain, policy)
    },
  }
}

/** Shared across processes and restarts through the KV service; the TTL is the policy's max_age. */
export function kvStsCache(kv: KeyValueStore, prefix = 'mta-sts:'): StsCache {
  return {
    get: async (domain, signal) => {
      const raw = await kv.get(`${prefix}${domain}`, signal)
      return raw === null ? null : (JSON.parse(raw) as StsPolicy)
    },
    set: (domain, policy, signal) => kv.set(`${prefix}${domain}`, JSON.stringify(policy), policy.maxAge, signal),
  }
}

export interface StsLookup {
  readonly policy: StsPolicy | null
  /** Set when discovery failed in a way TLS-RPT reports (RFC 8460 §4.3.1). */
  readonly failure?: TlsFailureType
  readonly detail?: string
}

export interface StsResolverOptions {
  readonly dns: DnsResolver
  readonly fetch: StsFetch
  readonly cache?: StsCache
  readonly clock?: Pick<Clock, 'now'>
  readonly timeoutMs?: number
}

/**
 * RFC 8461 §3–§5 discovery with a cache. The TXT id says whether the cached policy is current; a cached, unexpired
 * policy survives a missing TXT record or a failed fetch (§5.1), so an attacker who blocks DNS or HTTPS cannot strip
 * TLS from a domain already seen.
 */
export class StsResolver {
  readonly #opts: StsResolverOptions
  readonly #cache: StsCache
  readonly #inflight = new Map<string, Promise<StsLookup>>()

  constructor(opts: StsResolverOptions) {
    this.#opts = opts
    this.#cache = opts.cache ?? memoryStsCache()
  }

  lookup(domain: string, signal?: Cancellable): Promise<StsLookup> {
    const key = domain.toLowerCase()
    let p = this.#inflight.get(key)
    if (!p) {
      p = this.#lookup(key).finally(() => this.#inflight.delete(key))
      this.#inflight.set(key, p)
    }
    return untilAborted(p, signal)
  }

  /** Shared by every caller of the domain, so no caller's signal ends it: the DNS and fetch timeouts do. */
  async #lookup(domain: string): Promise<StsLookup> {
    const now = (this.#opts.clock ?? Date).now()
    const cached = await this.#cache.get(domain).catch(() => null)
    const live = cached && cached.fetchedAt + cached.maxAge * 1000 > now ? cached : null
    let id: string | null
    try {
      const txt = await this.#opts.dns.resolve(`_mta-sts.${domain}`, 'TXT')
      id = parseStsRecord(txt.records)
    } catch {
      return { policy: live }
    }
    if (id === null) return { policy: live }
    if (live && live.id === id) return { policy: live }
    let text: string
    try {
      text = await this.#opts.fetch(domain, AbortSignal.timeout(this.#opts.timeoutMs ?? 30_000))
    } catch (err) {
      return { policy: live, failure: 'sts-policy-fetch-error', detail: (err as Error).message }
    }
    const parsed = parseStsPolicy(text)
    if ('error' in parsed) return { policy: live, failure: 'sts-policy-invalid', detail: parsed.error }
    const policy: StsPolicy = { id, fetchedAt: now, ...parsed }
    await this.#cache.set(domain, policy).catch(() => undefined)
    return { policy }
  }
}
