import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, test } from 'node:test'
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

// What the server orders at start and on each DNS check: only names the DNS shows, and a failed name not again too soon.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-onboard-orders-'))
const conf = path.join(tmp, 'config')
const DOMAIN = 'example.test'
const ME = 'mail.example.test'
const HOSTS = ['mta-sts', 'autoconfig', 'autodiscover'].map((l) => `${l}.${DOMAIN}`)
const soa = { SOA: [{ nsname: 'ns1.example.test', hostmaster: 'h.example.test', serial: 1, minttl: 900 }] }
const bare: Zone = { [DOMAIN]: soa }
const complete: Zone = {
  ...bare,
  [ME]: { A: ['192.0.2.1'] },
  ...Object.fromEntries(HOSTS.map((h) => [h, { CNAME: [ME] }])),
}
let now = Date.UTC(2026, 11, 30, 21, 0)
let env: AcmeEnv
const nameServers = zoneResolver(bare)
const independent = zoneResolver(bare)
let withResolver = false
const running: HarakaService[] = []

const operator = {
  ok: true as const,
  identity: {} as never,
  principal: { id: 'p1', name: 'root@example.test', roles: ['operator'], tenant: null } as never,
  via: 'bearer' as const,
  session: null,
  token: null,
}
const authority: Authority = { zone: DOMAIN, negativeTtl: 900, dns: nameServers }

before(async () => {
  env = await acmeEnv()
  fs.mkdirSync(conf, { recursive: true })
  fs.writeFileSync(path.join(conf, 'me'), `${ME}\n`)
  fs.writeFileSync(path.join(conf, 'smtp.ini'), `[main]\nhost_list=${DOMAIN}\n`)
  fs.writeFileSync(
    path.join(conf, 'onboard.ini'),
    '[acme]\nenabled=true\n[monitor]\nenabled=false\n[doctor]\nport25_probe=\n',
  )
})
beforeEach(() => {
  now = Date.UTC(2026, 11, 30, 21, 0)
  nameServers.set(bare)
  independent.set(bare)
  withResolver = false
  env.acme.faults.rejectIdentifier = () => false
  fs.rmSync(env.dir, { recursive: true, force: true })
  fs.mkdirSync(env.dir)
})
after(async () => {
  await Promise.all(running.map((s) => s.drain?.(1000)))
  await env.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** A server process over the same config and ACME dir: calling it again is a restart. */
async function boot(): Promise<HarakaService> {
  const log = createLogger({ sinks: [] }, { scope: 'boot' })
  const services: Record<string, unknown> = {
    'auth.web': { verifyRequest: async () => operator },
    'onboard.dnsAuthority': async () => authority,
    ...(withResolver ? { 'onboard.checkResolvers': [{ name: '9.9.9.9', dns: independent, local: false }] } : {}),
  }
  const service = await onboardService({
    dns: nameServers,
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
    me: ME,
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
  running.push(service)
  return service
}

/** Starts the server and waits for its start-up orders to be placed, and stops it. */
async function restart(): Promise<HarakaService> {
  const service = await boot()
  await service.start?.()
  await service.drain?.(1000)
  return service
}

const newOrders = () => env.acme.seen.filter((s) => s.route === 'newOrder').length

async function certificates(service: HarakaService) {
  const sent = new AbortController()
  const res = (await service.http?.[0]?.handle(
    new Request(`http://x/api/v1/onboard/domains/${DOMAIN}/certificates`),
    sent.signal,
  )) as Response
  assert.equal(res.status, 200)
  const body = (await res.json()) as { names: HostCertificate[] }
  sent.abort()
  return body.names
}
async function check(service: HarakaService) {
  const sent = new AbortController()
  const res = (await service.http?.[0]?.handle(
    new Request(`http://x/api/v1/onboard/domains/${DOMAIN}/doctor`),
    sent.signal,
  )) as Response
  assert.equal(res.status, 200)
  await res.json()
  sent.abort()
}
const until = (service: HarakaService, status: HostCertificate['status']) =>
  waitFor(async () => {
    const rows = await certificates(service)
    return rows.every((r) => r.status === status) && rows
  }, `every certificate ${status}`)

test('names that are not in DNS are not ordered at start, however often the server restarts', async () => {
  const before = newOrders()
  for (let i = 0; i < 3; i++) await restart()
  assert.equal(newOrders(), before)
  // the sweep looked the names up before it held back
  assert.ok(nameServers.queries.includes(`A autoconfig.${DOMAIN}`))
  const service = await boot()
  assert.deepEqual(
    await certificates(service),
    HOSTS.map((name) => ({ name, status: 'waiting' })),
  )
  await check(service)
  assert.equal(newOrders(), before)
})

test('a name is ordered once the zone shows it and an independent resolver does too', async () => {
  withResolver = true
  nameServers.set(complete)
  const service = await boot()
  const before = newOrders()
  await service.start?.()
  await service.drain?.(1000)
  assert.equal(newOrders(), before, 'the resolver cannot see the names yet')

  independent.set(complete)
  const later = await boot()
  await check(later)
  await until(later, 'issued')
  assert.equal(newOrders(), before + 1)
})

test('a failed order is not repeated by a restart, and is tried again once its wait is over', async () => {
  nameServers.set(complete)
  env.acme.faults.rejectIdentifier = (name) => name === `autodiscover.${DOMAIN}`
  const first = await boot()
  const before = newOrders()
  await first.start?.()
  await until(first, 'failed')
  await first.drain?.(1000)
  assert.equal(newOrders(), before + 1)

  const restarted = await restart()
  assert.equal(newOrders(), before + 1, 'restarted inside the wait')
  const rows = await certificates(restarted)
  assert.deepEqual(
    rows.map((r) => `${r.name} ${r.status}`),
    HOSTS.map((h) => `${h} failed`),
  )
  assert.equal(rows[0]?.retryAt, new Date(now + RETRY_FAILED_MS).toISOString())
  assert.match(rows[0]?.error ?? '', /rejectedIdentifier/)
  assert.equal(rows[0]?.problem, 'rejectedIdentifier')

  env.acme.faults.rejectIdentifier = () => false
  const third = await boot()
  await third.start?.()
  await third.drain?.(1000)
  assert.equal(newOrders(), before + 1, 'a third start inside the wait')
  now += RETRY_FAILED_MS
  const fourth = await boot()
  await fourth.start?.()
  await until(fourth, 'issued')
  assert.equal(newOrders(), before + 2)
})
