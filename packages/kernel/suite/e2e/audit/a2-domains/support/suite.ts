import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServiceRef } from 'haraka/core'
import {
  detectDnsHost,
  dnsAuthorityRef,
  dnsProvidersRef,
  joinTxt,
  checkResolversRef,
  cloudflareProvider,
  type ProviderCredentials,
  resolverFlushRef,
  route53Provider,
} from '#onboard'
import { clockServiceRef, dnsServiceRef, type LogRecord, type Server } from 'haraka'
import { createServer } from 'haraka-suite'
import {
  type FakeCloudflare,
  type FakeCfZone,
  startFakeCloudflare,
} from '../../../../../../../conformance/admin/dns/cloudflare.ts'
import { type FakeAcme, startFakeAcme } from '../../../../../../../conformance/admin/acme/server.ts'
import {
  type FakeRoute53,
  type FakeZone,
  startFakeRoute53,
} from '../../../../../../../conformance/admin/dns/route53.ts'
import { TestClock } from '../../../../test/admin-ui/support/clock.ts'
import { Zone } from '../../../../test/admin-ui/support/zone.ts'

const here = (f: string) => fileURLToPath(new URL(f, import.meta.url))

export const OPERATOR = { username: 'root@admin.test', password: 'root-password' }
export const ME = 'mail.admin.test'
export const CLOUDFLARE_TOKEN = 'cf-token-suite-0123456789abcdef'
export const ROUTE53_KEY = { accessKeyId: 'AKIASUITESUITESUITE1', secretAccessKey: 'suiteSecret/suiteSecret+0123' }

/** The suite's fake Route 53, for the test hooks (`POST /__test/route53` adds a hosted zone). */
export const fakeRoute53Ref = createServiceRef<FakeRoute53>('test.route53')
export const fakeCloudflareRef = createServiceRef<FakeCloudflare>('test.cloudflare')

export interface AuditOptions {
  /** onboard.ini `[main] ipv4`; default the documentation address (never checked on blocklists). */
  readonly ipv4?: readonly string[]
  readonly ipv6?: readonly string[]
  /** onboard.ini `[dnsbl] lists`; default: the built-in lists. */
  readonly dnsblLists?: readonly string[]
  /** Run an ACME CA (the conformance fake) and turn `[acme]` on. */
  readonly acme?: boolean
  /** onboard.ini `[dkim] retire_after`. */
  readonly retireAfter?: string
  /** The doctor's outbound port 25 probe: a local listener that accepts (`open`) or a port nobody listens on. */
  readonly port25?: 'open' | 'closed'
  /** `[dnsbl] enabled`; default true. */
  readonly dnsbl?: boolean
  /**
   * The DNS check asks two recursive resolvers: `127.0.0.1` (the suite's zone, a cache on this machine) and `172.31.0.2`
   * (`zone.resolver('172.31.0.2')`, independent).
   */
  readonly resolvers?: boolean
  /** The server can clear its own resolver's cache (`flushes`), as with Unbound's `unbound-control`. */
  readonly flush?: boolean
  /** Never read: a different label gives a file or group its own server. */
  readonly label?: string
  readonly extraServices?: readonly string[]
  /** `false`: the server runs without the onboard service, so every `/api/v1/onboard` route is a 404. Default true. */
  readonly onboard?: boolean
}

export interface AuditSuite {
  readonly server: Server
  readonly url: string
  readonly zone: Zone
  readonly logs: LogRecord[]
  readonly route53: FakeRoute53
  readonly cloudflare: FakeCloudflare
  readonly acme: FakeAcme | undefined
  /** Host names the fake CA fails to validate. */
  readonly unreachable: Set<string>
  readonly serverIp: string
  /** The zones the server asked its resolver to forget (`flush: true`); each clears the held names of `zone`. */
  readonly flushes: string[][]
  readonly tmp: string
  close(): Promise<void>
}

/**
 * The admin suite's server (test/admin-ui/support/server.ts) with the knobs the domain, DNS, blocklist and
 * certificate audit needs: the sending addresses, the blocklist zones, a fake ACME CA, a short DKIM retire time.
 * Both monitors run (the real defaults): their first round waits a jittered fraction of an interval.
 */
export async function startAuditSuite(opts: AuditOptions = {}): Promise<AuditSuite> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-a2-domains-'))
  const logs: LogRecord[] = []
  const zone = new Zone()
  const clock = new TestClock()
  // the CA orders the server's own name and the client hosts CNAME to it: both must be in DNS before an order starts
  if (opts.acme) {
    zone.stand(ME, 'A', (opts.ipv4 ?? ['192.0.2.10'])[0] as string)
    zone.stand('admin.test', 'SOA', 'ns1.admin.test hostmaster.admin.test 1 900')
    zone.stand('admin.test', 'NS', 'ns1.admin.test')
  }
  const published = new Map<string, string[]>()
  const ipv4 = opts.ipv4 ?? ['192.0.2.10']
  // the "server's own AWS identity" is the SDK's default chain: here the fake's key, never what this machine has
  const awsEnv = { AWS_ACCESS_KEY_ID: ROUTE53_KEY.accessKeyId, AWS_SECRET_ACCESS_KEY: ROUTE53_KEY.secretAccessKey }
  const awsBefore = Object.fromEntries(Object.keys(awsEnv).map((k) => [k, process.env[k]]))
  Object.assign(process.env, awsEnv)
  let httpPort = 0
  const probe = opts.port25 ? net.createServer((c) => c.destroy()) : undefined
  if (probe) await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const probeTarget = probe ? `127.0.0.1:${(probe.address() as net.AddressInfo).port}` : ''
  if (probe && opts.port25 === 'closed') await new Promise((resolve) => probe.close(resolve))
  // The CA validates HTTP-01 while the server is still starting (it orders the server's own names at start): a
  // gateway on its own port holds each connection until the server's HTTP listener is up, then forwards it.
  let serverPort: (port: number) => void = () => {}
  const serverUp = new Promise<number>((resolve) => {
    serverPort = resolve
  })
  const gatewaySockets = new Set<net.Socket>()
  const gateway = opts.acme
    ? net.createServer((client) => {
        gatewaySockets.add(client)
        client.on('close', () => gatewaySockets.delete(client))
        void serverUp.then((port) => {
          const upstream = net.connect(port, '127.0.0.1')
          client.pipe(upstream).pipe(client)
          for (const sock of [client, upstream]) sock.on('error', () => sock.destroy())
        })
      })
    : undefined
  if (gateway) await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve))
  const gatewayPort = gateway ? (gateway.address() as net.AddressInfo).port : 0
  // the names in `unreachable` are ones the CA cannot reach: their HTTP-01 validation fails
  const unreachable = new Set<string>()
  const flushes: string[][] = []
  const acme = opts.acme
    ? await startFakeAcme({
        resolve: (identifier) => ({ host: '127.0.0.1', port: unreachable.has(identifier) ? 1 : gatewayPort }),
      })
    : undefined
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
  const cfPublished = new Map<string, string[]>()
  const cloudflare = await startFakeCloudflare({
    token: CLOUDFLARE_TOKEN,
    zones: [],
    onChange: (z: FakeCfZone) => {
      for (const k of cfPublished.get(z.id) ?? []) zone.unpublish(...(k.split(' ') as [string, string]))
      cfPublished.set(
        z.id,
        z.records.map((r) => `${r.name} ${r.type}`),
      )
      for (const r of z.records) {
        const d = r.data ?? {}
        const value =
          r.type === 'MX'
            ? `${r.priority} ${r.content}`
            : r.type === 'SRV'
              ? `${d.priority} ${d.weight} ${d.port} ${d.target}`
              : r.type === 'TXT'
                ? joinTxt(r.content)
                : r.content
        zone.publish(r.name, r.type, value)
      }
    },
  })
  let server: Server | undefined
  const cleanup = async () => {
    await server?.close()
    await route53.close()
    await cloudflare.close()
    await acme?.close()
    for (const c of gatewaySockets) c.destroy()
    if (gateway?.listening) await new Promise((resolve) => gateway.close(resolve))
    if (probe?.listening) await new Promise((resolve) => probe.close(resolve))
    for (const [k, v] of Object.entries(awsBefore)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  try {
    server = await createServer({
      config: {
        services: [
          'store',
          'auth',
          'autoconfig',
          ...(opts.onboard === false ? [] : [here('./onboard-service.ts')]),
          'smtp',
          'deliver',
          'lists',
          'outbound',
          'suppression',
          here('./test-hooks.ts'),
          ...(opts.extraServices ?? []),
          'admin-ui',
        ],
        me: ME,
        smtp: {
          main: { early_talker_delay: '0ms' },
          'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none', auth: 'none' },
          'listener:submission': { host: '127.0.0.1', port: 0, tls: 'none', auth: 'required' },
        },
        http: { main: { host: '127.0.0.1', port: 0 } },
        store: { main: { driver: 'memory', blob: 'memory' }, search: { dir: path.join(tmp, 'search') } },
        queue: { main: { dir: path.join(tmp, 'queue'), fsync: false } },
        retention: { main: { enabled: true }, archive: { dir: path.join(tmp, 'archive') } },
        outbound: { main: { me: ME }, shaping: { enabled: true } },
        shaping: {
          version: 1,
          sources: { ip1: {}, ip2: {} },
          pools: { bulk: ['ip1', 'ip2'] },
        },
        lists: { store: { path: path.join(tmp, 'lists.sqlite') }, limits: { per_ip: 0 } },
        suppression: { sqlite: { path: path.join(tmp, 'suppression.sqlite') } },
        auth: {
          main: { scrypt_cost: 10, scram_iterations: 4096, plaintext_without_tls: true, secret_key: 'suite-secret' },
          directory: { path: path.join(tmp, 'directory.sqlite') },
          bootstrap: { operator: OPERATOR.username, password: OPERATOR.password },
        },
        onboard: {
          main: { ipv4: [...ipv4], ...(opts.ipv6 ? { ipv6: [...opts.ipv6] } : {}) },
          dkim: { dir: path.join(tmp, 'dkim'), ...(opts.retireAfter ? { retire_after: opts.retireAfter } : {}) },
          publish: { dir: path.join(tmp, 'dns') },
          doctor: { port25_probe: probeTarget },
          ...(opts.dnsblLists || opts.dnsbl !== undefined
            ? {
                dnsbl: {
                  ...(opts.dnsblLists ? { lists: [...opts.dnsblLists] } : {}),
                  ...(opts.dnsbl === undefined ? {} : { enabled: opts.dnsbl }),
                },
              }
            : {}),
          ...(acme ? { acme: { enabled: true, directory_url: acme.directoryUrl, dir: path.join(tmp, 'acme') } } : {}),
        },
        admin: { main: { title: 'Haraka Admin' } },
      },
      services: [
        { ref: dnsServiceRef, impl: zone },
        { ref: clockServiceRef, impl: clock },
        ...(opts.resolvers
          ? [
              {
                ref: checkResolversRef,
                impl: [
                  { name: '127.0.0.1', dns: zone, local: true },
                  { name: '172.31.0.2', dns: zone.resolver('172.31.0.2'), local: false },
                ],
              },
            ]
          : []),
        ...(opts.flush
          ? [
              {
                ref: resolverFlushRef,
                impl: async (zones: readonly string[]) => {
                  flushes.push([...zones])
                  zone.forget()
                  return true
                },
              },
            ]
          : []),
        { ref: fakeRoute53Ref, impl: route53 },
        { ref: fakeCloudflareRef, impl: cloudflare },
        {
          ref: dnsAuthorityRef,
          impl: async (domain: string) => {
            const host = await detectDnsHost(domain, zone.nameServers)
            if (host.zone === null) return null
            const soa = (await zone.nameServers.resolve(host.zone, 'SOA')).records[0]
            return { zone: host.zone, negativeTtl: soa?.minttl ?? 300, dns: zone.nameServers }
          },
        },
        {
          ref: dnsProvidersRef,
          impl: (c: ProviderCredentials) => {
            return c.provider === 'cloudflare' ? cloudflareProvider(c, cloudflare.url) : route53Provider(c, route53.url)
          },
        },
      ],
      log: { sinks: [{ format: 'json', write: (r) => void logs.push(r) }] },
    })
    await server.listen()
  } catch (err) {
    await cleanup()
    throw err
  }
  httpPort = server.http?.port as number
  serverPort(httpPort)
  return {
    server,
    url: `http://127.0.0.1:${httpPort}`,
    zone,
    logs,
    route53,
    cloudflare,
    acme,
    unreachable,
    serverIp: ipv4[0] as string,
    flushes,
    tmp,
    close: cleanup,
  }
}
