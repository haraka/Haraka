import type { ClientInfo, DirectoryBackend, VerifiedRequest } from '#auth'
import { HttpError, json, noContent, problem, readBody } from '#auth'
import { type Cancellable, HarakaError, type Logger } from 'haraka/core'
import { parseDomain } from 'haraka/idna'
import type { HttpMount } from 'haraka'
import { AcmeThrottledError } from './acme/index.ts'
import type { AcmeManagerLike } from './certificates.ts'
import { type DkimAlgorithm, DkimKeyError, type DkimKeyFile, dkimRecordValue } from './dkim.ts'
import type { DnsHost } from './dns-host.ts'
import type { DnsblMonitor } from './dnsbl-monitor.ts'
import type { DoctorReport } from './doctor.ts'
import type { HostCertificate } from './host-certificates.ts'
import type { Publisher } from './publish/publisher.ts'
import { PublishError, type PublishErrorCode } from './publish/provider.ts'
import type { DnsRecord } from './records.ts'
import { meaningTexts } from './dnsbl.ts'
import { english, say } from './text.ts'
import { visibleReports } from './todo.ts'

/** What the routes need from the service; the service builds it from config, the key directory and DNS. */
export interface Onboarding {
  records(domain: string): Promise<DnsRecord[]>
  /** Runs the doctor and keeps the report as the domain's latest; `published`: the records just changed. */
  doctor(domain: string, signal: Cancellable, published?: boolean): Promise<DoctorReport>
  /** The latest report of the scheduled checks (or of a manual run). */
  latest(domain: string): DoctorReport | null
  /** The certificates of the domain's client host names; `acme`: whether this server orders them. */
  certificates(domain: string): Promise<{ acme: boolean; names: HostCertificate[] }>
  reports(): DoctorReport[]
  dnsHost(domain: string, signal: Cancellable): Promise<DnsHost>
  keys(domain: string): Promise<DkimKeyFile[]>
  generateKey(domain: string, algorithm?: DkimAlgorithm, bits?: number): Promise<DkimKeyFile>
  activateKey(domain: string, selector: string): Promise<DkimKeyFile[]>
  removeKey(domain: string, selector: string): Promise<void>
  /** Whether `<selector>._domainkey.<domain>` publishes this key. */
  published(domain: string, key: DkimKeyFile, signal: Cancellable): Promise<boolean>
  readonly publisher: Publisher
}

export interface OnboardRoutesOptions {
  readonly onboarding: Onboarding
  /** `client` is the HTTP peer the listener passes: auto-ban and the TLS rule for passwords need it. */
  readonly verify: (request: Request, signal: Cancellable, client?: ClientInfo) => Promise<VerifiedRequest>
  readonly directory?: DirectoryBackend
  readonly acme?: AcmeManagerLike
  /** The blocklist checks of the server's own sending addresses (`onboard.ini [dnsbl]`). */
  readonly blocklists?: Blocklists
  /** Request-time lines, under the `[admin]` scope. */
  readonly log?: Logger
}

export interface Blocklists {
  readonly monitor: Pick<DnsblMonitor, 'view' | 'checkNow' | 'mute' | 'unmute'>
  enabled(): boolean
  /** A Spamhaus DQS key is set. */
  dqs(): boolean
}

interface Caller {
  readonly name: string
  readonly operator: boolean
  readonly tenant: string | null
}

type Handler = (c: {
  request: Request
  params: Record<string, string>
  caller: Caller
  signal: Cancellable
}) => Promise<Response>

interface Route {
  readonly method: string
  readonly pattern: RegExp
  readonly names: readonly string[]
  /**
   * `tenant`: operators, and tenant admins for their own domains. `tenants`: operators and tenant admins, for a list
   * the handler scopes to the caller's tenant.
   */
  readonly scope: 'operator' | 'tenant' | 'tenants'
  readonly handle: Handler
}

const route = (method: string, path: string, scope: Route['scope'], handle: Handler): Route => {
  const names: string[] = []
  const pattern = new RegExp(
    `^${path.replace(/:(\w+)/g, (_m, n: string) => {
      names.push(n)
      return '([^/]+)'
    })}/?$`,
  )
  return { method, pattern, names, scope, handle }
}

const NO_LONGER_NEEDED = say('purpose.dkim.retired-unneeded')

const keyInfo = (k: DkimKeyFile, records: readonly DnsRecord[], domain: string) => ({
  selector: k.selector,
  algorithm: k.algorithm,
  ...(k.bits ? { bits: k.bits } : {}),
  state: k.state,
  createdAt: new Date(k.createdAt).toISOString(),
  ...(k.keepUntil === undefined ? {} : { keepUntil: new Date(k.keepUntil).toISOString() }),
  record:
    records.find((r) => r.id === `dkim:${k.selector}`) ??
    ({
      id: `dkim:${k.selector}`,
      type: 'TXT',
      name: `${k.selector}._domainkey.${domain}`,
      value: dkimRecordValue(k.algorithm, k.publicKey),
      ttl: records[0]?.ttl ?? 3600,
      purpose: english(NO_LONGER_NEEDED),
      purposeText: NO_LONGER_NEEDED,
      required: false,
    } satisfies DnsRecord),
})

async function optionalBody(request: Request): Promise<Record<string, unknown>> {
  if (!request.headers.get('content-type') && (request.headers.get('content-length') ?? '0') === '0') return {}
  return readBody(request)
}

/**
 * `/api/v1/onboard` (docs/reference/onboard-api.md): DNS records, the doctor, DKIM keys and ACME. Like s-auth's admin mounts it
 * is `auth: none` and verifies each request through s-auth's web sessions, CSRF included.
 */
export function onboardMount(opts: OnboardRoutesOptions): HttpMount {
  const o = opts.onboarding
  const domainKeys = async (domain: string) => {
    const [keys, records] = await Promise.all([o.keys(domain), o.records(domain)])
    return keys.map((k) => keyInfo(k, records, domain))
  }
  const acme = () => {
    if (!opts.acme) throw new HttpError(503, 'acme-disabled', 'set [acme] enabled=true in onboard.ini')
    return opts.acme
  }
  const routes: Route[] = [
    ...(opts.blocklists ? blocklistRoutes(opts.blocklists) : []),
    route('GET', '/domains/:domain/records', 'tenant', async ({ params }) =>
      json({ domain: params.domain, records: await o.records(params.domain as string) }),
    ),
    route('GET', '/domains/:domain/doctor', 'tenant', async ({ params, signal }) =>
      json(await o.doctor(params.domain as string, signal)),
    ),
    route('GET', '/domains/:domain/dns-host', 'tenant', async ({ params, signal }) =>
      json(await o.dnsHost(params.domain as string, signal)),
    ),
    route('GET', '/domains/:domain/publish', 'tenant', async ({ params, signal }) =>
      json(await o.publisher.info(params.domain as string, signal)),
    ),
    route('PUT', '/domains/:domain/publish/credentials', 'tenant', async ({ request, params, caller, signal }) => {
      const body = await readBody(request)
      // `role` publishes as the server's own AWS identity, which may reach zones beyond the tenant's
      if (body.mode === 'role' && !caller.operator)
        throw new HttpError(403, 'forbidden', "the server's own AWS identity is the operator's: give an access key")
      return json({ credentials: await o.publisher.saveCredentials(params.domain as string, body, signal) })
    }),
    route('DELETE', '/domains/:domain/publish/credentials', 'tenant', async ({ params, signal }) => {
      await o.publisher.removeCredentials(params.domain as string, signal)
      return noContent()
    }),
    route('POST', '/domains/:domain/publish/preview', 'tenant', async ({ params, signal }) =>
      json(await o.publisher.preview(params.domain as string, signal)),
    ),
    route('POST', '/domains/:domain/publish', 'tenant', async ({ request, params, signal }) => {
      const accept = (await optionalBody(request)).accept ?? []
      if (
        !Array.isArray(accept) ||
        accept.length > 500 ||
        !accept.every((a) => typeof a === 'string' && a.length <= 300)
      )
        throw new HttpError(400, 'invalid-request', 'accept must be a list of record ids')
      const domain = params.domain as string
      const result = await o.publisher.publish(domain, accept as string[], signal)
      return json({ ...result, report: await o.doctor(domain, signal, true) })
    }),
    route('GET', '/domains/:domain/report', 'tenant', async ({ params }) =>
      json({ report: o.latest(params.domain as string) }),
    ),
    route('GET', '/domains/:domain/certificates', 'tenant', async ({ params }) =>
      json(await o.certificates(params.domain as string)),
    ),
    route('GET', '/dns-status', 'tenants', async ({ caller, signal }) => {
      const domains = (await visibleReports(o.reports(), opts.directory, caller, signal)).map(({ report, tenant }) => ({
        ...report,
        tenant,
        checks: report.checks.filter((c) => c.status !== 'ok'),
      }))
      return json({ domains: domains.sort((a, b) => a.domain.localeCompare(b.domain)) })
    }),
    route('GET', '/domains/:domain/dkim', 'tenant', async ({ params }) =>
      json({ keys: await domainKeys(params.domain as string) }),
    ),
    route('POST', '/domains/:domain/dkim', 'operator', async ({ request, params }) => {
      const body = await optionalBody(request)
      const algorithm = body.algorithm ?? undefined
      if (algorithm !== undefined && algorithm !== 'rsa-sha256' && algorithm !== 'ed25519-sha256')
        throw new HttpError(400, 'invalid-request', 'algorithm must be rsa-sha256 or ed25519-sha256')
      const bits = body.bits ?? undefined
      if (bits !== undefined && (typeof bits !== 'number' || ![1024, 2048, 3072, 4096].includes(bits)))
        throw new HttpError(400, 'invalid-request', 'bits must be 1024, 2048, 3072 or 4096')
      const domain = params.domain as string
      const key = await o.generateKey(domain, algorithm as DkimAlgorithm | undefined, bits as number | undefined)
      return json(keyInfo(key, await o.records(domain), domain), 201)
    }),
    route('POST', '/domains/:domain/dkim/:selector/activate', 'operator', async ({ request, params, signal }) => {
      const body = await optionalBody(request)
      const domain = params.domain as string
      const key = (await o.keys(domain)).find((k) => k.selector === params.selector)
      if (!key) throw new HttpError(404, 'not-found')
      if (body.force !== true && key.state !== 'active' && !(await o.published(domain, key, signal)))
        throw new HttpError(
          409,
          'dkim-not-published',
          `publish ${key.selector}._domainkey.${domain} first: receivers would fail every signature`,
        )
      await o.activateKey(domain, key.selector)
      return json({ keys: await domainKeys(domain) })
    }),
    route('DELETE', '/domains/:domain/dkim/:selector', 'operator', async ({ params }) => {
      await o.removeKey(params.domain as string, params.selector as string)
      return noContent()
    }),
    route('GET', '/certificates', 'operator', async () =>
      json({ certificates: opts.acme ? await opts.acme.certificates() : [], orders: opts.acme?.orders() ?? [] }),
    ),
    route('POST', '/certificates', 'operator', async ({ request }) => {
      const body = await readBody(request)
      const names = body.names
      if (
        !Array.isArray(names) ||
        names.length === 0 ||
        names.length > 100 ||
        !names.every((n) => typeof n === 'string')
      )
        throw new HttpError(400, 'invalid-request', 'names must be a list of DNS names')
      const parsed = names.map((n: string) => parseDomain(n))
      for (const [i, p] of parsed.entries()) {
        if (!p.ok) throw new HttpError(400, 'invalid-request', `${names[i]}: ${p.reason}`)
      }
      // 202: the order runs on after this response, so the request's signal (aborted once it is sent) must not end it
      // (at most 100 names: one order)
      const [order] = await acme()
        .order(parsed.map((p) => (p as { domain: string }).domain))
        .catch((err: unknown) => {
          if (err instanceof AcmeThrottledError) throw new HttpError(429, 'acme-throttled', err.message)
          throw err
        })
      return json(order, 202)
    }),
    route('GET', '/certificates/orders/:id', 'operator', async ({ params }) => {
      const order = acme().getOrder(params.id as string)
      if (!order) throw new HttpError(404, 'not-found')
      return json(order)
    }),
  ]

  const callerOf = (v: VerifiedRequest & { ok: true }): Caller => {
    const roles = v.principal.roles ?? []
    return {
      name: v.principal.name,
      operator: roles.includes('operator'),
      tenant: roles.includes('tenant-admin') ? v.principal.tenant : null,
    }
  }

  /** Tenant admins see only their own tenant's domains; anything else is 404 so other tenants' names do not leak. */
  const mayRead = async (caller: Caller, domain: string, signal: Cancellable) => {
    if (caller.operator) return true
    if (caller.tenant === null || !opts.directory) return false
    const d = await opts.directory.domain(domain, signal)
    return d !== null && d.tenant === caller.tenant
  }

  return {
    prefix: '/api/v1/onboard',
    auth: 'none',
    async handle(request, signal, client) {
      const path = new URL(request.url).pathname.slice('/api/v1/onboard'.length) || '/'
      let methodMismatch = false
      for (const r of routes) {
        const m = r.pattern.exec(path)
        if (!m) continue
        if (r.method !== request.method) {
          methodMismatch = true
          continue
        }
        let params: Record<string, string>
        try {
          params = Object.fromEntries(r.names.map((n, i) => [n, decodeURIComponent(m[i + 1] as string).toLowerCase()]))
        } catch {
          return problem(400, 'invalid-request', 'malformed percent-encoding')
        }
        const verified = await opts.verify(request, signal, client)
        if (!verified.ok) return verified.response
        if (params.domain !== undefined) {
          const domain = parseDomain(params.domain)
          if (!domain.ok) return problem(400, 'invalid-domain', domain.reason)
          params.domain = domain.domain
        }
        const caller = callerOf(verified)
        if (!caller.operator) {
          if (r.scope === 'operator' || caller.tenant === null) return problem(403, 'forbidden')
          if (r.scope === 'tenant' && !(params.domain && (await mayRead(caller, params.domain, signal))))
            return problem(404, 'not-found')
        }
        // dns-host also answers for a host name below a zone; tenant admins already pass `mayRead` above
        if (caller.operator && params.domain !== undefined && opts.directory && !path.endsWith('/dns-host')) {
          if ((await opts.directory.domain(params.domain, signal)) === null) return problem(404, 'not-found')
        }
        const response = await run(r, request, params, caller, signal)
        if (r.method !== 'GET')
          opts.log?.info(`admin ${caller.name} ${r.method} ${new URL(request.url).pathname} -> ${response.status}`)
        return response
      }
      return methodMismatch ? problem(405, 'method-not-allowed') : problem(404, 'not-found')
    },
  }
}

const DAY = 86_400_000
const MUTE_DAYS = [1, 7, 30]

const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString())

async function blocklistView(b: Blocklists, signal: Cancellable) {
  const v = await b.monitor.view(signal)
  return {
    enabled: b.enabled(),
    dqs: b.dqs(),
    addresses: v.addresses,
    skipped: v.skipped,
    more: v.more,
    lists: v.lists.map((l) => ({ zone: l.zone, ipv4: l.ipv4, ipv6: l.ipv6, delist: l.delist })),
    results: v.results.map((r) => ({
      ...r,
      meaningTexts: meaningTexts(
        v.lists.find((l) => l.zone === r.list),
        r.answers,
      ),
      checkedAt: iso(r.checkedAt),
      listedSince: iso(r.listedSince),
      mutedUntil: iso(r.mutedUntil),
    })),
    checkedAt: iso(v.checkedAt),
  }
}

/** `/blocklists`: the sending addresses on the DNS blocklists, "check now", and the mutes; the operator's. */
function blocklistRoutes(b: Blocklists): Route[] {
  return [
    route('GET', '/blocklists', 'operator', async ({ signal }) => json(await blocklistView(b, signal))),
    route('POST', '/blocklists/check', 'operator', async ({ signal }) => {
      if (!b.enabled()) throw new HttpError(409, 'dnsbl-disabled', 'set [dnsbl] enabled=true in onboard.ini')
      const checked = await b.monitor.checkNow(signal)
      if (!checked.ok) {
        const seconds = Math.ceil(checked.retryAfterMs / 1000)
        const res = problem(429, 'rate-limited', `checked moments ago: try again in ${seconds} s`)
        res.headers.set('retry-after', String(seconds))
        return res
      }
      return json(await blocklistView(b, signal))
    }),
    route('PUT', '/blocklists/mutes', 'operator', async ({ request, signal }) => {
      const { address, list, days } = await readBody(request)
      if (typeof address !== 'string' || typeof list !== 'string' || !MUTE_DAYS.includes(days as number))
        throw new HttpError(400, 'invalid-request', 'give address, list and days (1, 7 or 30)')
      if (!(await b.monitor.mute(address.toLowerCase(), list.toLowerCase(), (days as number) * DAY)))
        throw new HttpError(404, 'not-found', 'that address has not been checked on that list')
      return json(await blocklistView(b, signal))
    }),
    route('DELETE', '/blocklists/mutes/:address/:list', 'operator', async ({ params }) => {
      const ended = await b.monitor.unmute(params.address as string, params.list as string)
      return ended ? noContent() : problem(404, 'not-found')
    }),
  ]
}

const PUBLISH_STATUS: Readonly<Record<PublishErrorCode, number>> = {
  'invalid-request': 400,
  'credentials-rejected': 400,
  'zone-not-reachable': 400,
  'provider-error': 502,
  'secret-key-required': 409,
  'publish-unsupported': 409,
  'credentials-required': 409,
}

async function run(r: Route, request: Request, params: Record<string, string>, caller: Caller, signal: Cancellable) {
  try {
    return await r.handle({ request, params, caller, signal })
  } catch (err) {
    if (err instanceof HttpError)
      return problem(err.status, err.type, err.message === err.type ? undefined : err.message)
    if (err instanceof PublishError) return problem(PUBLISH_STATUS[err.code], err.code, err.message)
    if (err instanceof HarakaError && err.code.startsWith('DNS_')) return problem(502, 'dns-lookup-failed', err.message)
    if (err instanceof DkimKeyError)
      return problem(
        err.code === 'not-found' ? 404 : err.code === 'key-active' || err.code === 'key-retiring' ? 409 : 400,
        err.code,
        err.message,
      )
    throw err
  }
}
