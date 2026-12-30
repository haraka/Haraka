import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { createConfigLoader } from '@haraka/config/schema'
import { createLogger } from 'haraka/core'
import { waitFor } from '@haraka/testing'
import type { HarakaService, ServiceContext } from 'haraka'
import { type Zone, zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import {
  type Authority,
  createAcmeManager,
  type HostCertificate,
  onboardService,
  RETRY_FAILED_MS,
} from '../../src/onboard/index.ts'
import { type AcmeEnv, acmeEnv } from './support/acme-env.ts'

// The client host names' certificate, ordered by the DNS check once their records are on the zone's name servers.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-onboard-hosts-'))
const conf = path.join(tmp, 'config')
const DOMAIN = 'example.test'
const HOSTS = ['mta-sts', 'autoconfig', 'autodiscover'].map((l) => `${l}.${DOMAIN}`)
const zone: Zone = {
  [DOMAIN]: { SOA: [{ nsname: 'ns1.example.test', hostmaster: 'h.example.test', serial: 1, minttl: 900 }] },
}
let now = Date.UTC(2026, 11, 9)
let env: AcmeEnv
let service: HarakaService
const nameServers = zoneResolver(zone)
const resolver = zoneResolver(zone)

const operator = {
  ok: true as const,
  identity: {} as never,
  principal: { id: 'p1', name: 'root@example.test', roles: ['operator'], tenant: null } as never,
  via: 'bearer' as const,
  session: null,
  token: null,
}
const authority: Authority = { zone: DOMAIN, negativeTtl: 900, dns: nameServers }
const services: Record<string, unknown> = {
  'auth.web': { verifyRequest: async () => operator },
  'onboard.dnsAuthority': async () => authority,
}

before(async () => {
  env = await acmeEnv()
  fs.mkdirSync(conf, { recursive: true })
  fs.writeFileSync(path.join(conf, 'me'), 'mail.example.test\n')
  fs.writeFileSync(path.join(conf, 'onboard.ini'), '[acme]\nenabled=true\n[doctor]\nport25_probe=\n')
  const log = createLogger({ sinks: [] }, { scope: 'boot' })
  service = await onboardService({
    dns: resolver,
    now: () => now,
    acme: () => {
      const m = createAcmeManager({
        directoryUrl: env.acme.directoryUrl,
        dir: env.dir,
        log: env.log,
        pollIntervalMs: 5,
        now: () => now,
      })
      env.mounts.splice(0, env.mounts.length, m.responder)
      return m
    },
  })({
    config: createConfigLoader({ kind: 'directory', dir: conf, watch: false }, log),
    me: 'mail.example.test',
    root: tmp,
    log,
    services: {
      get: () => {
        throw new Error('unused')
      },
      find: (ref: { id: string }) => services[ref.id],
    },
    kernel: undefined,
    signal: new AbortController().signal,
  } as unknown as ServiceContext)
})
after(async () => {
  await service.drain?.(1000)
  await env.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

async function get<T>(p: string): Promise<T> {
  const sent = new AbortController()
  const res = (await service.http?.[0]?.handle(new Request(`http://x/api/v1/onboard${p}`), sent.signal)) as Response
  assert.equal(res.status, 200)
  const body = (await res.json()) as T
  sent.abort()
  return body
}
const certificates = () => get<{ acme: boolean; names: HostCertificate[] }>(`/domains/${DOMAIN}/certificates`)
const statuses = async () => (await certificates()).names.map((n) => `${n.name} ${n.status}`)
const settled = () =>
  waitFor(async () => {
    const s = await statuses()
    return !s.some((x) => x.endsWith(' ordering')) && s
  }, 'the order to settle')

test('the DNS check orders the client hosts their certificate once a resolver shows the records', async () => {
  await get(`/domains/${DOMAIN}/doctor`)
  assert.deepEqual(await certificates(), { acme: true, names: HOSTS.map((name) => ({ name, status: 'waiting' })) })

  // on the name servers only, hidden by the resolver's cache: the CA asks resolvers, so nothing is ordered yet
  const records = Object.fromEntries(HOSTS.map((h) => [h, { CNAME: ['mail.example.test'] }]))
  nameServers.set({ ...zone, ...records })
  type Report = { checks: { id: string; status: string; visible?: boolean }[] }
  const hidden = await get<Report>(`/domains/${DOMAIN}/doctor`)
  const autoconfig = hidden.checks.find((c) => c.id === 'autoconfig')
  assert.deepEqual([autoconfig?.status, autoconfig?.visible], ['ok', false])
  assert.equal(env.acme.seen.filter((s) => s.route === 'newOrder').length, 0)
  assert.deepEqual(await certificates(), { acme: true, names: HOSTS.map((name) => ({ name, status: 'waiting' })) })

  resolver.set({ ...zone, ...records })
  env.acme.faults.rejectIdentifier = (name) => name === 'autodiscover.example.test'
  const report = await get<Report>(`/domains/${DOMAIN}/doctor`)
  assert.deepEqual([report.checks.find((c) => c.id === 'autoconfig')?.visible], [true])
  assert.deepEqual(
    await settled(),
    HOSTS.map((h) => `${h} failed`),
  )
  assert.match((await certificates()).names[0]?.error ?? '', /rejectedIdentifier|autodiscover/)

  // a failed name waits before it is ordered again
  env.acme.faults.rejectIdentifier = () => false
  await get(`/domains/${DOMAIN}/doctor`)
  assert.deepEqual(
    await statuses(),
    HOSTS.map((h) => `${h} failed`),
  )
  now += RETRY_FAILED_MS
  await get(`/domains/${DOMAIN}/doctor`)
  assert.deepEqual(
    await settled(),
    HOSTS.map((h) => `${h} issued`),
  )
  const orders = env.acme.seen.filter((s) => s.route === 'newOrder').length
  await get(`/domains/${DOMAIN}/doctor`)
  assert.equal(env.acme.seen.filter((s) => s.route === 'newOrder').length, orders)
})
