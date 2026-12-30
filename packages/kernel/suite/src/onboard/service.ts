import { createHash, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { authConfigShape, directoryServiceRef, problem, sealKey, type VerifiedRequest, webAuthServiceRef } from '#auth'
import { loadClientSettings, mtaStsPolicy } from '#autoconfig'
import { schema } from '@haraka/config/schema'
import { type Cancellable, type DnsResolver, dnsServiceRef, metricsServiceRef, type PrincipalId } from 'haraka/core'
import { firstProcess } from 'haraka/extension'
import { compileShaping, outboundConfigSchema, type ShapingLayer, shapingLayerSchema } from 'haraka/outbound'
import { adminTokenRef, configDirOf, plainHttpRef, readSmtpConfig, systemServers } from 'haraka'
import type { HarakaService, HttpMount, ServiceContext, ServiceFactory } from 'haraka'
import { createAcmeManager } from './acme/index.ts'
import type { AcmeManagerLike } from './certificates.ts'
import {
  checkResolvers,
  checkResolversRef,
  commandFlush,
  flushZones,
  type ResolverFlush,
  resolverFlushRef,
} from './check-resolvers.ts'
import { type OnboardConfig, onboardConfigShape } from './config.ts'
import type { CheckResolver } from './lookup.ts'
import type { DkimKeyFile } from './dkim.ts'
import { dkimKeysRef, openDkimKeys } from './dkim-service.ts'
import { authoritativeOnly, dnsAuthorityRef, findAuthority } from './authority.ts'
import { detectDnsHost } from './dns-host.ts'
import { certificateOrders, hostCertificates, serviceHosts } from './host-certificates.ts'
import { nameCheck } from './name-check.ts'
import { type PolicyFetcher, port25Probe, type RedirectFetcher, runDoctor } from './doctor.ts'
import { type Dnsbl, lookupDnsbl, parseDnsbls, sendingAddresses } from './dnsbl.ts'
import { dnsblNotice, operatorRecipients } from './dnsbl-mail.ts'
import { type DnsblChange, DnsblMonitor } from './dnsbl-monitor.ts'
import { DnsMonitor, runChecks } from './monitor.ts'
import { dnsProvidersRef } from './publish/provider.ts'
import { createPublisher, defaultProviders } from './publish/publisher.ts'
import { PublishStore } from './publish/store.ts'
import { type DnsRecord, domainRecords, mxHosts } from './records.ts'
import { SeenMemory } from './seen.ts'
import { listenForChallenges, type ResponderListener } from './responder-listener.ts'
import { type Onboarding, type OnboardRoutesOptions, onboardMount } from './routes.ts'
import { hasGeneratedPassword } from './generated-password.ts'
import { heldPostsRef, todoMount } from './todo.ts'
import { bookingEngineRef } from '../booking/engine.ts'
import { storeMaintenanceRef } from '../store-maintenance.ts'
import { queueSystemMail, systemMessageId } from '../system-mail.ts'

export interface OnboardServiceOptions {
  /** Default: the server's `dnsServiceRef`. */
  readonly dns?: DnsResolver
  readonly fetchPolicy?: PolicyFetcher
  readonly fetchRedirect?: RedirectFetcher
  /** Builds the ACME manager when `[acme] enabled`; default `createAcmeManager` from the `[acme]` settings. */
  readonly acme?: (cfg: OnboardConfig['acme'] & { dir: string }, ctx: ServiceContext) => AcmeManagerLike
  readonly now?: () => number
  /** The monitor's sleep between rounds (tests). */
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>
}

export { configDirOf } from 'haraka'

async function readPem(file: string): Promise<string | null> {
  return readFile(file, 'utf8').catch(() => null)
}

const defaultAcme: NonNullable<OnboardServiceOptions['acme']> = (cfg, ctx) =>
  createAcmeManager({
    directoryUrl: cfg.directory_url,
    dir: cfg.dir,
    log: ctx.log,
    renewBeforeDays: cfg.renew_before_days,
    maxFailuresPerHour: cfg.max_failures_per_hour,
    ...(cfg.email ? { email: cfg.email } : {}),
  })

const PROBE_CACHE_MS = 10 * 60_000

const digest = (s: string) => createHash('sha256').update(s).digest()
const sameSecret = (given: string, expected: string) => timingSafeEqual(digest(given), digest(expected))

const TOKEN_OPERATOR = 'admin-token' as PrincipalId

/** The operator behind a correct admin token: a principal with no account, named for the request log. */
const tokenOperator: VerifiedRequest = {
  ok: true,
  identity: {
    principal: TOKEN_OPERATOR,
    account: null,
    username: TOKEN_OPERATOR,
    authzid: null,
    mechanism: 'BEARER',
    credential: 'token',
    tenant: null,
    domain: null,
  },
  principal: {
    id: TOKEN_OPERATOR,
    kind: 'individual',
    name: TOKEN_OPERATOR,
    tenant: null,
    account: null,
    emails: [],
    disabled: false,
    roles: ['operator'],
  },
  via: 'bearer',
  session: null,
  token: null,
}

/**
 * DNS records, the doctor, DKIM keys, ACME and the blocklist checks of the sending addresses behind `/api/v1/onboard`,
 * and the admin API's to-do counts (`/api/v1/todo`), as a service for `config/services`.
 */
export function onboardService(opts: OnboardServiceOptions = {}): ServiceFactory {
  return async (ctx: ServiceContext): Promise<HarakaService> => {
    const configDir = configDirOf(ctx.root)
    const handle = await ctx.config.load('onboard.ini', schema(onboardConfigShape))
    const cfg = () => handle.current().value as OnboardConfig
    const client = await loadClientSettings(ctx)
    const keys = ctx.services.find(dkimKeysRef) ?? (await openDkimKeys(ctx, opts.now))
    const dns = () => opts.dns ?? ctx.services.get(dnsServiceRef)
    const log = ctx.log.child({ scope: 'admin', origin: 'onboard' })
    const directory = ctx.services.find(directoryServiceRef)
    const acmeCfg = cfg().acme
    const acme = acmeCfg.enabled
      ? (opts.acme ?? defaultAcme)({ ...acmeCfg, dir: path.resolve(configDir, acmeCfg.dir || 'acme') }, ctx)
      : undefined
    let challenges: ResponderListener | undefined

    /** The certificate each MX host presents: ACME's when it has one, else tls.ini's. */
    const certificates = async (hosts: readonly string[]): Promise<Map<string, string>> => {
      const tls = ((await ctx.config.raw('tls.ini', 'ini').catch(() => null)) as { main?: { cert?: string } } | null)
        ?.main
      const filePem = await readPem(path.resolve(configDir, tls?.cert ?? 'tls_cert.pem'))
      const out = new Map<string, string>()
      for (const host of hosts) {
        const issued = await acme?.certStore.lookup(host)
        const pem = issued ? Buffer.from(issued.cert).toString() : filePem
        if (pem) out.set(host, pem)
      }
      return out
    }

    const records = async (domain: string, dkim?: readonly DkimKeyFile[]) => {
      const c = cfg()
      return domainRecords({
        domain,
        me: ctx.me,
        config: c,
        client: client(),
        dkim: dkim ?? (await keys.list(domain)),
        ...(opts.now ? { now: opts.now() } : {}),
        ...(c.dane.enabled ? { certificates: await certificates(mxHosts({ config: c, me: ctx.me })) } : {}),
      })
    }
    /** The domains this server hosts mail for: the directory's local ones, else smtp.ini `host_list` (no directory). */
    const listHosted = async (): Promise<readonly string[]> => {
      if (!directory?.admin) return (await readSmtpConfig(ctx.config)).main.host_list
      return (await directory.admin.listDomains({})).flatMap((d) => (d.kind === 'local' ? [d.name] : []))
    }
    const hostedDomains = async (): Promise<readonly string[]> => {
      try {
        return await listHosted()
      } catch (err) {
        log.warn(`acme: cannot list the hosted domains: ${(err as Error).message}; ordering for ${ctx.me} only`)
        return []
      }
    }

    /** The probe's answer holds for a while: every domain's check in a round shares it. */
    let probed: { target: string; at: number; open: Promise<boolean> } | undefined
    const probePort25 = (target: string, fresh: boolean) => () => {
      const now = (opts.now ?? Date.now)()
      // its own deadline: an aborted request must not leave "blocked" in the cache
      if (fresh || probed?.target !== target || now - probed.at > PROBE_CACHE_MS)
        probed = { target, at: now, open: port25Probe(target)(AbortSignal.timeout(cfg().doctor.timeout)) }
      return probed.open
    }

    const authorityOf = () => ctx.services.find(dnsAuthorityRef) ?? findAuthority(dns())
    /** The listed resolvers; else each of the system's when that is the server's DNS service; else its one resolver. */
    const recursive = (): readonly CheckResolver[] | undefined => {
      const given = ctx.services.find(checkResolversRef)
      if (given) return given
      const listed = cfg().dns.check_resolvers
      const specs = listed.length ? listed : (systemServers(dns()) ?? [])
      const found = checkResolvers(specs, cfg().doctor.timeout)
      return found.length ? found : undefined
    }
    const flush: ResolverFlush = (zones, signal) =>
      (ctx.services.find(resolverFlushRef) ?? commandFlush(cfg().dns.flush_command, log))(zones, signal)
    const seen = new SeenMemory()
    const certOrders = acme
      ? certificateOrders({
          acme,
          resolving: (names, signal) =>
            nameCheck({
              dns: dns(),
              authority: authorityOf(),
              ...(recursive() ? { resolvers: recursive() } : {}),
              timeoutMs: cfg().doctor.timeout,
            })(names, signal),
          now: opts.now ?? Date.now,
          log,
        })
      : undefined
    /** The names whose certificates a look at `domain` may order: the server's own and the client hosts'. */
    const certificateNames = (domain: string) => [ctx.me, ...serviceHosts(domain)]
    const publishedAt = new Map<string, number>()

    /** `fresh`: an explicit request, so no answer of ours is reused. */
    const doctorOptions = (fresh: boolean) => {
      const resolvers = recursive()
      return {
        dns: dns(),
        seen,
        authority: authorityOf(),
        ...(resolvers ? { resolvers } : {}),
        timeoutMs: cfg().doctor.timeout,
        ...(opts.fetchPolicy ? { fetchPolicy: opts.fetchPolicy } : {}),
        ...(opts.fetchRedirect ? { fetchRedirect: opts.fetchRedirect } : {}),
        ...(opts.now ? { now: opts.now } : {}),
        ...(cfg().doctor.port25_probe ? { probePort25: probePort25(cfg().doctor.port25_probe, fresh) } : {}),
      }
    }

    const secret = (await ctx.config.load('auth.ini', schema(authConfigShape))).current().value.main.secret_key
    const store = new PublishStore(
      path.resolve(configDir, cfg().publish.dir || 'dns'),
      secret ? sealKey(`onboard-dns:${secret}`) : null,
    )
    const publisher = createPublisher({
      store,
      providers: ctx.services.find(dnsProvidersRef) ?? defaultProviders,
      host: (domain, signal) => detectDnsHost(domain, dns(), signal),
      records: (domain) => records(domain),
      onWritten: (domain, names, signal) => flush(flushZones(domain, names), signal).then(() => undefined),
      tenantOf: async (domain, signal) => (await directory?.domain(domain, signal))?.tenant ?? null,
      now: opts.now ?? Date.now,
    })

    /** `published`: the records were just written; `fresh`: an explicit request. The monitor's rounds are neither. */
    const check = async (domain: string, signal: Cancellable, o: { published?: boolean; fresh?: boolean } = {}) => {
      const c = cfg()
      const now = (opts.now ?? Date.now)()
      const publishedMs = o.published ? now : Date.parse(monitor.latest(domain)?.publishedAt ?? '')
      const report = await runDoctor(
        {
          domain,
          records: await records(domain),
          ...(Number.isNaN(publishedMs) ? {} : { publishedAt: publishedMs }),
          mxHosts: mxHosts({ config: c, me: ctx.me }),
          addresses: [...c.main.ipv4, ...c.main.ipv6],
          mtaStsPolicy: mtaStsPolicy(client().mtaSts),
          davUrl: client().dav?.url ?? null,
        },
        doctorOptions(o.fresh ?? false),
        signal,
      )
      await certOrders
        ?.sweep(certificateNames(domain), signal)
        .catch((err: Error) =>
          log.warn(`acme: cannot order the certificate for ${domain}'s client hosts: ${err.message}`),
        )
      return report
    }
    const monitor = new DnsMonitor({
      domains: () => listHosted(),
      check,
      now: opts.now ?? Date.now,
      intervalMs: cfg().monitor.interval,
      persist: { load: () => store.reports(), save: (reports) => store.saveReports(reports) },
      ...(ctx.services.find(metricsServiceRef) && {
        gauge: ctx.services
          .get(metricsServiceRef)
          .gauge('dns_checks', 'Checks in the latest DNS report of every domain, by status', ['status']),
      }),
      ...(certOrders && { recheck: (domain: string) => certOrders.nextLook(certificateNames(domain)) }),
      log,
      ...(opts.wait ? { wait: opts.wait } : {}),
    })
    const stopMonitor = new AbortController()
    let monitoring: Promise<void> | undefined
    let sweeping: Promise<void> | undefined

    const outboundIni = await ctx.config.load('outbound.ini', outboundConfigSchema)
    const shapingFiles = [
      await ctx.config.load('shaping.json', shapingLayerSchema),
      await ctx.config.load('shaping.yaml', shapingLayerSchema),
    ]
    /** The source addresses of the egress pools, while outbound sends through them (traffic shaping on). */
    const egressAddresses = (): string[] => {
      if (!outboundIni.current().value.shaping.enabled) return []
      try {
        const shaping = compileShaping(shapingFiles.map((f) => f.current().value as ShapingLayer))
        const pooled = new Set([...shaping.pools.values()].flat().map((m) => m.source))
        return [...shaping.sources.values()].flatMap((s) =>
          s.address !== null && pooled.has(s.name) ? [s.address] : [],
        )
      } catch (err) {
        log.warn(`dnsbl: the egress sources are not checked: ${(err as Error).message}`)
        return []
      }
    }
    let dnsblsOf: readonly string[] | undefined
    let dnsbls: readonly Dnsbl[] = []
    const lists = (): readonly Dnsbl[] => {
      const entries = cfg().dnsbl.lists
      if (entries !== dnsblsOf) {
        const parsed = parseDnsbls(entries)
        for (const e of parsed.errors) log.warn(`dnsbl: onboard.ini [dnsbl] lists: ${e}; left out`)
        dnsbls = parsed.lists
        dnsblsOf = entries
      }
      return dnsbls
    }
    const notifyOperators = async (changes: readonly DnsblChange[], signal: Cancellable) => {
      const postmaster =
        (await readSmtpConfig(ctx.config)).main.postmaster?.replace(/^<|>$/g, '') || `postmaster@${ctx.me}`
      const to = await operatorRecipients(directory?.admin, postmaster, signal)
      const now = (opts.now ?? Date.now)()
      const message = dnsblNotice({
        me: ctx.me,
        to,
        changes,
        date: new Date(now),
        messageId: systemMessageId('dnsbl', ctx.me, now),
      })
      await queueSystemMail({ me: ctx.me, services: ctx.services, keys }, to, message, signal)
    }
    const blocklists = new DnsblMonitor({
      addresses: async () => sendingAddresses([...cfg().main.ipv4, ...cfg().main.ipv6, ...egressAddresses()]),
      lists,
      lookup: (address, list, signal) =>
        lookupDnsbl(
          address,
          list,
          {
            dns: dns(),
            timeoutMs: cfg().doctor.timeout,
            ...(cfg().dnsbl.dqs_key ? { dqsKey: cfg().dnsbl.dqs_key as string } : {}),
          },
          signal,
        ),
      notify: notifyOperators,
      now: opts.now ?? Date.now,
      intervalMs: cfg().dnsbl.interval,
      persist: { load: () => store.blocklists(), save: (state) => store.saveBlocklists(state) },
      log,
    })

    const onboarding: Onboarding = {
      publisher,
      records: (domain) => records(domain),
      doctor: async (domain, signal, published) => {
        const o = { published: published === true, fresh: true }
        if (published) publishedAt.set(domain, (opts.now ?? Date.now)())
        let report = await check(domain, signal, o)
        // this server's resolver may hold an old answer the name servers contradict: clear it, then ask again
        const stale = report.checks
          .filter((c) => c.sources?.some((v) => v.local && (v.sight === 'missing' || v.sight === 'wrong')))
          .flatMap((c) => c.expected?.name ?? [])
        if (stale.length && (await flush(flushZones(domain, stale), signal))) report = await check(domain, signal, o)
        await monitor.record(report, published ? cfg().main.ttl * 1000 : undefined)
        return report
      },
      latest: (domain) => monitor.latest(domain),
      certificates: async (domain) => ({
        acme: acme !== undefined,
        names: acme ? await hostCertificates(acme, domain, publishedAt.get(domain)) : [],
      }),
      reports: () => monitor.reports(),
      dnsHost: (domain, signal) => detectDnsHost(domain, dns(), signal),
      keys: (domain) => keys.list(domain),
      generateKey: (domain, algorithm, bits) =>
        keys.generate(domain, algorithm ?? cfg().dkim.algorithm, bits ?? cfg().dkim.bits),
      activateKey: (domain, selector) => keys.activate(domain, selector),
      removeKey: (domain, selector) => keys.remove(domain, selector),
      published: async (domain, key, signal) => {
        const record = (await records(domain, [{ ...key, state: 'active' }])).find(
          (r) => r.id === `dkim:${key.selector}`,
        )
        // before the key is published: asked of the zone's name servers only, so no resolver caches its absence
        const authority = await authorityOf()(domain, signal)
        if (!authority) return false
        const report = await runDoctor(
          { domain, records: [record as DnsRecord], mxHosts: [], addresses: [], mtaStsPolicy: null },
          { dns: authoritativeOnly(authority), timeoutMs: cfg().doctor.timeout },
          signal,
        )
        return report.checks[0]?.status === 'ok'
      },
    }

    const verify: OnboardRoutesOptions['verify'] = async (request, signal, client) => {
      // the install's admin token (http.ini [admin] token, else <root>/data/admin.token) is an operator, as on /api/v1
      const token = ctx.services.find(adminTokenRef)
      const given = request.headers.get('authorization')?.match(/^Bearer (\S+)$/)?.[1]
      if (token !== undefined && given !== undefined && sameSecret(given, token)) return tokenOperator
      const web = ctx.services.find(webAuthServiceRef)
      if (!web)
        return {
          ok: false,
          response: problem(503, 'no-web-auth', 'list the auth service before onboard in config/services'),
        }
      return web.verifyRequest(request, client, signal)
    }
    const mount = onboardMount({
      onboarding,
      verify,
      log,
      blocklists: {
        monitor: blocklists,
        enabled: () => cfg().dnsbl.enabled,
        dqs: () => Boolean(cfg().dnsbl.dqs_key),
      },
      ...(acme ? { acme } : {}),
      ...(directory ? { directory } : {}),
    })
    const todo = todoMount({
      reports: onboarding.reports,
      verify,
      held: () => ctx.services.find(heldPostsRef),
      video: () => ctx.services.find(bookingEngineRef),
      maintenance: () => ctx.services.find(storeMaintenanceRef),
      blocklists: async () => (cfg().dnsbl.enabled ? (await blocklists.alerting()).length : 0),
      ...(acme ? { acme } : {}),
      ...(directory ? { directory } : {}),
      ...(directory &&
        ctx.root !== null && {
          generatedPassword: (principal, signal) =>
            hasGeneratedPassword(ctx.root as string, directory, principal, signal),
        }),
    })
    const http: HttpMount[] = [mount, todo, ...(acme ? [acme.responder] : [])]
    return {
      name: 'onboard',
      http,
      ...(acme ? { certStores: [acme.certStore] } : {}),
      start: async () => {
        await monitor.load()
        const rounds = [
          ...(cfg().monitor.enabled ? [monitor.round] : []),
          // one process checks and mails; every process serves the state the store holds
          ...(cfg().dnsbl.enabled && firstProcess() ? [blocklists.round] : []),
        ]
        if (rounds.length) monitoring = runChecks(rounds, stopMonitor.signal, opts.wait)
        if (!acme) return
        await acme.start()
        const plain = ctx.services.find(plainHttpRef)
        if (plain) log.info(`acme: HTTP-01 challenges on the http.ini [redirect] listener (port ${plain.port})`)
        else if (acmeCfg.listen) {
          challenges = await listenForChallenges(acmeCfg.listen, acme.responder)
          log.info(`acme: HTTP-01 responder on ${acmeCfg.listen} (port ${challenges.port})`)
        }
        // quickstart's promise: enabling ACME gets the server its certificates, no operator order needed. The names
        // are looked up first, so the sweep runs on after start.
        sweeping = (async () => {
          const names = [ctx.me, ...(await hostedDomains()).flatMap(serviceHosts)]
          await certOrders?.sweep(names, stopMonitor.signal)
        })().catch((err: Error) => log.warn(`acme: cannot order the certificates at start: ${err.message}`))
      },
      drain: async () => {
        stopMonitor.abort()
        await monitoring
        await sweeping
        await challenges?.close()
        await acme?.stop()
      },
      health: () => [{ name: 'onboard', ok: true }],
    }
  }
}

export const service: ServiceFactory = onboardService()
