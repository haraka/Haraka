import type { Cancellable } from 'haraka/core'
import type { DnsHost } from '../dns-host.ts'
import type { DnsRecord } from '../records.ts'
import { cloudflareProvider } from './cloudflare.ts'
import { type AppliedPlan, applyPlan, ownedKey, type PlannedChange, planChanges, spfTermKey } from './plan.ts'
import {
  type DnsProvider,
  type ProviderFactory,
  type ProviderId,
  PublishError,
  parseCredentials,
  route53Policy,
} from './provider.ts'
import { route53Provider } from './route53.ts'
import type { PublishStore } from './store.ts'

/** The real hosts' APIs. */
export const defaultProviders: ProviderFactory = (c) =>
  c.provider === 'cloudflare' ? cloudflareProvider(c) : route53Provider(c)

export interface PublisherOptions {
  readonly store: PublishStore
  readonly providers: ProviderFactory
  readonly host: (domain: string, signal: Cancellable) => Promise<DnsHost>
  readonly records: (domain: string) => Promise<DnsRecord[]>
  /** Called after a publish with the names it wrote, to clear caches this server holds of them. */
  readonly onWritten?: (domain: string, names: readonly string[], signal: Cancellable) => Promise<void>
  /** The domain's tenant: its credentials are that tenant's (null: the operator's). */
  readonly tenantOf: (domain: string, signal: Cancellable) => Promise<string | null>
  readonly now: () => number
}

export interface PublishInfo {
  readonly host: DnsHost
  /** The stored credentials' summary (no secret), null when none are stored. */
  readonly credentials: Readonly<Record<string, string>> | null
  /** Route 53: the IAM policy the credentials need. */
  readonly policy: string | null
}

export interface PublishPreview {
  readonly zone: string
  readonly provider: ProviderId
  readonly changes: readonly PlannedChange[]
}

export interface PublishResult extends PublishPreview {
  readonly applied: Pick<AppliedPlan, 'upserts' | 'deletes'>
}

export interface Publisher {
  info(domain: string, signal: Cancellable): Promise<PublishInfo>
  saveCredentials(domain: string, body: Record<string, unknown>, signal: Cancellable): Promise<Record<string, string>>
  removeCredentials(domain: string, signal: Cancellable): Promise<void>
  preview(domain: string, signal: Cancellable): Promise<PublishPreview>
  /** Applies the creates and updates, and the conflicts named in `accept`; then the caller runs the doctor. */
  publish(domain: string, accept: readonly string[], signal: Cancellable): Promise<PublishResult>
}

/** DNS publishing for a domain: where it is hosted, the tenant's credentials for that host, the plan, the writes. */
export function createPublisher(o: PublisherOptions): Publisher {
  const running = new Map<string, Promise<unknown>>()

  const target = async (domain: string, signal: Cancellable) => {
    const host = await o.host(domain, signal)
    const id = host.provider?.publish ? (host.provider.id as ProviderId) : null
    if (host.zone === null || id === null)
      throw new PublishError(
        'publish-unsupported',
        `Publishing needs Route 53 or Cloudflare; ${domain} is hosted ${host.provider ? `at ${host.provider.name}` : 'elsewhere'}`,
      )
    return { host, zone: host.zone, id, tenant: await o.tenantOf(domain, signal) }
  }

  const withProvider = async <T>(
    domain: string,
    signal: Cancellable,
    work: (p: DnsProvider, zone: string, id: ProviderId) => Promise<T>,
  ): Promise<T> => {
    const t = await target(domain, signal)
    const credentials = await o.store.credentials(t.tenant, t.id)
    if (credentials === null)
      throw new PublishError('credentials-required', `Enter the ${t.host.provider?.name} credentials first`)
    // the server's own AWS identity may reach zones beyond the tenant's, whoever stored the credentials and when
    if (t.tenant !== null && credentials.provider === 'route53' && credentials.mode === 'role')
      throw new PublishError(
        'credentials-required',
        `The server's own AWS identity does not publish a tenant's domain: save an access key for ${domain}`,
      )
    const provider = o.providers(credentials)
    try {
      return await work(provider, t.zone, t.id)
    } finally {
      provider.close()
    }
  }

  const plan = (domain: string, signal: Cancellable) =>
    withProvider(domain, signal, async (p, zone, provider) => {
      const [records, sets, owned] = await Promise.all([o.records(domain), p.list(zone, signal), o.store.owned(domain)])
      return { zone, provider, changes: planChanges(records, zone, sets, owned), sets }
    })

  return {
    async info(domain, signal) {
      const host = await o.host(domain, signal)
      const id = host.provider?.publish ? (host.provider.id as ProviderId) : null
      if (id === null) return { host, credentials: null, policy: null }
      const credentials = await o.store.summary(await o.tenantOf(domain, signal), id)
      return { host, credentials, policy: id === 'route53' ? route53Policy(credentials?.hostedZoneId ?? null) : null }
    },

    async saveCredentials(domain, body, signal) {
      const c = parseCredentials(body)
      const t = await target(domain, signal)
      if (c.provider !== t.id)
        throw new PublishError('invalid-request', `${domain} is hosted at ${t.host.provider?.name}, not ${c.provider}`)
      const provider = o.providers(c)
      try {
        await provider.verify(t.zone, signal)
      } finally {
        provider.close()
      }
      return o.store.saveCredentials(t.tenant, c, o.now())
    },

    async removeCredentials(domain, signal) {
      const t = await target(domain, signal)
      await o.store.removeCredentials(t.tenant, t.id)
    },

    async preview(domain, signal) {
      const { zone, provider, changes } = await plan(domain, signal)
      return { zone, provider, changes }
    },

    async publish(domain, accept, signal) {
      const previous = running.get(domain) ?? Promise.resolve()
      const run = previous
        .catch(() => {})
        .then(async () => {
          // planned again here, from the zone as it is now: the preview the user saw may be stale
          const { zone, provider, changes, sets } = await plan(domain, signal)
          const applied = applyPlan(changes, new Set(accept), sets)
          await withProvider(domain, signal, async (p) => {
            for (const s of applied.deletes) {
              await p.delete(zone, s, signal)
              await o.store.recordPublished(
                domain,
                [],
                s.values.map((v) => ownedKey(s.type, s.name, v)),
              )
            }
            for (const s of applied.upserts) {
              await p.upsert(zone, s, signal)
              const keys = new Set(s.values.map((v) => ownedKey(s.type, s.name, v)))
              // the SPF terms this server added live in the TXT set's ledger too: they are what a later merge drops
              const terms = s.type === 'TXT' ? spfTermKey(s.name, '') : null
              const ofTerms = (k: string) => terms !== null && k.startsWith(terms)
              await o.store.recordPublished(
                domain,
                applied.written.filter((k) => keys.has(k) || ofTerms(k)),
                applied.released.filter((k) => k.startsWith(`${s.type} ${s.name.toLowerCase()} `) || ofTerms(k)),
              )
            }
          })
          await o.onWritten?.(
            domain,
            [...applied.upserts, ...applied.deletes].map((s) => s.name),
            signal,
          )
          return { zone, provider, changes, applied: { upserts: applied.upserts, deletes: applied.deletes } }
        })
      running.set(domain, run)
      try {
        return await run
      } finally {
        if (running.get(domain) === run) running.delete(domain)
      }
    },
  }
}
