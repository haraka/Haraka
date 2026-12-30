import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import type { Server } from 'haraka'
import { dnsServiceRef } from 'haraka/core'
import { createServer } from 'haraka-suite'
import { type FakeCloudflare, startFakeCloudflare } from '../../../../../conformance/admin/dns/cloudflare.ts'
import { type Zone, zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import {
  checkResolversRef,
  cloudflareProvider,
  commandFlush,
  dnsAuthorityRef,
  dnsProvidersRef,
  type DnsRecord,
  type DoctorReport,
  flushZones,
  type ProviderCredentials,
  resolverFlushRef,
} from '../../src/onboard/index.ts'
import { zoneOf } from './support.ts'

const tmp = mkdtempSync(path.join(os.tmpdir(), 'haraka-onboard-flush-'))
const CF_TOKEN = 'operator-token-0123456789abc'
const soa = [{ nsname: 'ada.ns.cloudflare.com', hostmaster: 'h.example', serial: 1, minttl: 300 }]
const delegation: Zone = { 'op.test': { SOA: soa, NS: ['ada.ns.cloudflare.com'] } }
const system = zoneResolver(delegation)
/** This server's own resolver: its cache holds "no such record" until the flush. */
const local = zoneResolver(delegation)
const independent = zoneResolver(delegation)
const nameServers = zoneResolver(delegation)
const flushed: string[][] = []
let afterFlush = () => {}
let cf: FakeCloudflare
let server: Server
let base: string
let call: (method: string, p: string, body?: unknown) => Promise<{ status: number; body: unknown }>

before(async () => {
  cf = await startFakeCloudflare({ token: CF_TOKEN, zones: [{ id: 'cfop', name: 'op.test', records: [] }] })
  server = await createServer({
    config: {
      services: ['auth', 'onboard'],
      me: 'mail.op.test',
      http: { main: { host: '127.0.0.1', port: 0 } },
      auth: {
        main: { scrypt_cost: 10, scram_iterations: 4096, secret_key: 'install-secret' },
        directory: { path: path.join(tmp, 'directory.sqlite') },
        bootstrap: { operator: 'root@op.test', password: 'root-password-1' },
      },
      onboard: {
        main: { ipv4: '192.0.2.1' },
        dkim: { dir: path.join(tmp, 'dkim') },
        publish: { dir: path.join(tmp, 'dns') },
        doctor: { port25_probe: '' },
      },
    },
    services: [
      { ref: dnsServiceRef, impl: system },
      { ref: dnsAuthorityRef, impl: async () => ({ zone: 'op.test', negativeTtl: 900, dns: nameServers }) },
      {
        ref: checkResolversRef,
        impl: [
          { name: '127.0.0.1', dns: local, local: true },
          { name: '172.31.0.2', dns: independent, local: false },
        ],
      },
      {
        ref: resolverFlushRef,
        impl: async (zones: readonly string[]) => {
          flushed.push([...zones])
          afterFlush()
          return true
        },
      },
      {
        ref: dnsProvidersRef,
        impl: (c: ProviderCredentials) => cloudflareProvider(c as never, cf.url),
      },
    ],
    log: { sinks: [{ format: 'json', write: () => {} }] },
  })
  await server.listen()
  base = `http://127.0.0.1:${server.http?.port}`
  const login = await fetch(`${base}/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'root@op.test', password: 'root-password-1' }),
  })
  const bearer = ((await login.json()) as { access_token: string }).access_token
  call = async (method, p, body) => {
    const res = await fetch(`${base}/api/v1${p}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }
  assert.equal((await call('PUT', '/directory/domains/op.test', {})).status, 200)
})
after(async () => {
  await server?.close()
  await cf?.close()
  rmSync(tmp, { recursive: true, force: true })
})

describe('the server’s resolver cache and the DNS check', () => {
  test('a publish clears this server’s resolver of the names it wrote: the whole domain in one flush', async () => {
    const saved = await call('PUT', '/onboard/domains/op.test/publish/credentials', {
      provider: 'cloudflare',
      token: CF_TOKEN,
    })
    assert.equal(saved.status, 200, JSON.stringify(saved.body))
    const done = await call('POST', '/onboard/domains/op.test/publish', {})
    assert.equal(done.status, 200, JSON.stringify(done.body))
    assert.deepEqual(flushed[0], ['op.test'])
  })

  test('a re-check that finds the server’s resolver holding an old answer clears it and asks again', async () => {
    const records = ((await call('GET', '/onboard/domains/op.test/records')).body as { records: DnsRecord[] }).records
    const zone = zoneOf(records, { ...delegation })
    nameServers.set(zone)
    independent.set(zone)
    local.set(delegation)
    afterFlush = () => local.set(zone)
    flushed.length = 0
    const before = local.queries.length
    const report = (await call('GET', '/onboard/domains/op.test/doctor')).body as DoctorReport
    // the seam stands for unbound-control: once it ran, the resolver answers from the name servers again
    const spf = report.checks.find((c) => c.id === 'spf')
    assert.equal(spf?.status, 'ok')
    assert.equal(spf?.sources, undefined)
    assert.ok(local.queries.length > before)
    assert.equal(flushed.length, 1)
    assert.ok(flushed[0]?.includes('op.test'))
  })

  test('nothing is cleared when no source disagrees', async () => {
    const records = ((await call('GET', '/onboard/domains/op.test/records')).body as { records: DnsRecord[] }).records
    const zone = zoneOf(records, { ...delegation })
    for (const r of [local, independent, nameServers]) r.set(zone)
    flushed.length = 0
    await call('GET', '/onboard/domains/op.test/doctor')
    assert.deepEqual(flushed, [])
  })
})

describe('commandFlush', () => {
  const log = { warn: () => {} }
  test('runs `<command> flush_zone <name>` for each zone', async () => {
    const out = path.join(tmp, 'calls.txt')
    const script = path.join(tmp, 'fake-unbound-control')
    writeFileSync(script, `#!/bin/sh\necho "$@" >> ${out}\n`)
    chmodSync(script, 0o755)
    assert.equal(await commandFlush(script, log)(['example.test', 'mail.other.test']), true)
    assert.equal(readFileSync(out, 'utf8'), 'flush_zone example.test\nflush_zone mail.other.test\n')
  })

  test('a program that is not installed, or an empty command, is no failure', async () => {
    assert.equal(await commandFlush(path.join(tmp, 'absent'), log)(['example.test']), false)
    assert.equal(await commandFlush('', log)(['example.test']), false)
  })

  test('a program that fails is logged and reported as not run', async () => {
    const warnings: string[] = []
    assert.equal(await commandFlush('false', { warn: (m: string) => warnings.push(m) })(['example.test']), false)
    assert.equal(warnings.length, 1)
  })

  test('the domain covers every name below it; names elsewhere are flushed on their own', () => {
    assert.deepEqual(flushZones('example.test', ['_dmarc.example.test.', 'Example.Test', '_25._tcp.mail.other.test']), [
      'example.test',
      '_25._tcp.mail.other.test',
    ])
    assert.deepEqual(flushZones('example.test', ['mail.other.test']), ['mail.other.test'])
  })
})
