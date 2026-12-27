import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  detectDnsHost,
  dnsAuthorityRef,
  dnsProvidersRef,
  joinTxt,
  type ProviderCredentials,
  route53Provider,
} from '#onboard'
import { clockServiceRef, dnsServiceRef, type LogRecord, type Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { type FakeRoute53, type FakeZone, startFakeRoute53 } from '../../../../../../conformance/admin/dns/route53.ts'
import { fakeRoute53Ref, OPERATOR, ROUTE53_KEY, ME, SERVER_IP } from '../../../test/admin-ui/support/server.ts'
import { TestClock } from '../../../test/admin-ui/support/clock.ts'
import { Zone } from '../../../test/admin-ui/support/zone.ts'

const here = (f: string) => fileURLToPath(new URL(f, new URL('../../../test/admin-ui/support/', import.meta.url)))

export { OPERATOR } from '../../../test/admin-ui/support/server.ts'
export { fakeRoute53Ref }

export interface Suite {
  readonly server: Server
  readonly url: string
  readonly smtp: { readonly mx: number; readonly submission: number }
  readonly zone: Zone
  readonly logs: LogRecord[]
  readonly clock: TestClock
  /** The DNS host's API onboard publishes to; its writes show up in `zone`. */
  readonly route53: FakeRoute53
  close(): Promise<void>
}

export interface SuiteOptions {
  readonly port?: number
  /** Mount `/__test` (zone controls). */
  readonly testHooks?: boolean
  /** Compose `haraka-suite/webmail` too, for the header's link to it. */
  readonly webmail?: boolean
  /** Compose `haraka-suite/jmap` too: the accounts then keep their own language. */
  readonly jmap?: boolean
  /** The admin UI's `assets` dir; default: the package's ui-dist, built at start when missing. */
  readonly assets?: string
  /** Keep the data here instead of a temp dir removed on close. */
  readonly dataDir?: string
  /** http.ini `[admin] token`: the core's operator routes then refuse loopback clients without it. */
  readonly adminToken?: string
  /** Config sections merged over the suite's own, one level of sections deep (`{ ban: { main: { ip_threshold: 3 } } }`). */
  readonly extra?: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>>
}

/**
 * The real server composed as an install would be: store, s-auth (SQLite directory, bootstrap operator), SMTP,
 * local delivery, outbound, autoconfig, the onboard API and the admin UI, on one HTTP
 * listener. DNS is the test zone; no http.ini admin token, so the core's operator routes answer loopback clients.
 */
export async function startSuite(opts: SuiteOptions = {}): Promise<Suite> {
  const tmp = opts.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-admin-ui-'))
  const logs: LogRecord[] = []
  const zone = new Zone()
  const clock = new TestClock()
  let server: Server | undefined
  const published = new Map<string, string[]>()
  const route53 = await startFakeRoute53({
    accessKeyId: ROUTE53_KEY.accessKeyId,
    zones: [],
    onChange: (z: FakeZone) => {
      for (const k of published.get(z.id) ?? []) zone.unpublish(...(k.split(' ') as [string, string]))
      published.set(
        z.id,
        z.sets.map((s) => `${s.name.replace(/\.$/, '')} ${s.type}`),
      )
      for (const s of z.sets)
        for (const v of s.values)
          zone.publish(s.name, s.type, s.type === 'TXT' ? joinTxt(v) : v.replace(/(?<=\S)\.$/, ''))
    },
  })
  try {
    server = await createServer({
      config: mergeConfig(
        {
          services: [
            'store',
            'auth',
            'autoconfig',
            'onboard',
            'smtp',
            'deliver',
            'lists',
            'outbound',
            'suppression',
            ...(opts.testHooks ? [here('./test-hooks.ts')] : []),
            ...(opts.jmap ? ['jmap'] : []),
            ...(opts.webmail ? ['webmail'] : []),
            'admin-ui',
          ],
          me: ME,
          smtp: {
            main: { early_talker_delay: '0ms' },
            'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none', auth: 'none' },
            'listener:submission': { host: '127.0.0.1', port: 0, tls: 'none', auth: 'required' },
          },
          http: {
            main: { host: '127.0.0.1', port: opts.port ?? 0 },
            ...(opts.adminToken ? { admin: { token: opts.adminToken } } : {}),
          },
          store: { main: { driver: 'memory', blob: 'memory' }, search: { dir: path.join(tmp, 'search') } },
          queue: { main: { dir: path.join(tmp, 'queue'), fsync: false } },
          retention: { main: { enabled: true }, archive: { dir: path.join(tmp, 'archive') } },
          outbound: { main: { me: ME }, shaping: { enabled: true } },
          // two sources from the system's address; ip2 is warming up for ten years, so its caps always show
          shaping: {
            version: 1,
            sources: {
              ip1: {},
              ip2: {
                warmup: {
                  start: '2026-01-01',
                  schedule: [
                    { day: 1, per_hour: 10000, per_day: 100000 },
                    { day: 3650, per_day: 200000 },
                  ],
                },
              },
            },
            pools: { bulk: ['ip1', { source: 'ip2', weight: 3 }] },
          },
          lists: {
            store: { path: path.join(tmp, 'lists.sqlite') },
            // every test posts from loopback: the per-IP bound on holds would refuse posts once the tests hold enough
            limits: { per_ip: 0 },
          },
          suppression: { sqlite: { path: path.join(tmp, 'suppression.sqlite') } },
          auth: {
            // PLAIN without TLS lets tests submit over a plain loopback socket.
            main: { scrypt_cost: 10, scram_iterations: 4096, plaintext_without_tls: true, secret_key: 'suite-secret' },
            directory: { path: path.join(tmp, 'directory.sqlite') },
            bootstrap: { operator: OPERATOR.username, password: OPERATOR.password },
          },
          onboard: {
            main: { ipv4: [SERVER_IP] },
            dkim: { dir: path.join(tmp, 'dkim') },
            publish: { dir: path.join(tmp, 'dns') },
            doctor: { port25_probe: '' },
          },
          admin: { main: { title: 'Haraka Admin', ...(opts.assets ? { assets: opts.assets } : {}) } },
        },
        opts.extra,
      ),
      services: [
        { ref: dnsServiceRef, impl: zone },
        { ref: clockServiceRef, impl: clock },
        { ref: fakeRoute53Ref, impl: route53 },
        // the zone's name servers answer as published, whatever the resolver holds (`zone.hold`)
        {
          ref: dnsAuthorityRef,
          impl: async (domain: string) => {
            const host = await detectDnsHost(domain, zone.nameServers)
            if (host.zone === null) return null
            const soa = (await zone.nameServers.resolve(host.zone, 'SOA')).records[0]
            return { zone: host.zone, negativeTtl: soa?.minttl ?? 300, dns: zone.nameServers }
          },
        },
        // Cloudflare is covered by the onboard tests; the suite publishes through Route 53
        {
          ref: dnsProvidersRef,
          impl: (c: ProviderCredentials) => {
            if (c.provider !== 'route53') throw new Error('the suite fakes Route 53 only')
            return route53Provider(c, route53.url)
          },
        },
      ],
      log: { sinks: [{ format: 'json', write: (r) => void logs.push(r) }] },
    })
    await server.listen()
  } catch (err) {
    await server?.close()
    await route53.close()
    if (opts.dataDir === undefined) fs.rmSync(tmp, { recursive: true, force: true })
    throw err
  }
  const port = (name: string) => server?.listeners.find((l) => l.name === name)?.port as number
  const s = server
  return {
    server: s,
    url: `http://127.0.0.1:${s.http?.port}`,
    smtp: { mx: port('mx'), submission: port('submission') },
    zone,
    logs,
    clock,
    route53,
    close: async () => {
      await s.close()
      await route53.close()
      if (opts.dataDir === undefined) fs.rmSync(tmp, { recursive: true, force: true })
    },
  }
}

type Sections = Record<string, Record<string, Record<string, unknown>>>

function mergeConfig<T extends object>(base: T, extra: SuiteOptions['extra']): T {
  const out = structuredClone(base) as unknown as Sections
  for (const [file, sections] of Object.entries(extra ?? {}))
    for (const [section, values] of Object.entries(sections)) {
      out[file] ??= {}
      out[file][section] = { ...out[file][section], ...values }
    }
  return out as unknown as T
}
