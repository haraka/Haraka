import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { dnsServiceRef } from 'haraka/core'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import {
  configDirOf,
  dnsAuthorityRef,
  type DnsRecord,
  type DoctorReport,
  reverseName,
} from '../../src/onboard/index.ts'
import { zoneOf } from './support.ts'

// The onboard API composed by the real server (library mode) behind s-auth's web sessions.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-onboard-service-'))
const keysDir = path.join(tmp, 'dkim')
const dns = zoneResolver({})
/** The zone's own name servers, which the checks before a publish ask instead of the server's resolver. */
const nameServers = zoneResolver({})
let server: Server
let base: string

async function token(username: string, password: string): Promise<string> {
  const res = await fetch(`${base}/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  assert.equal(res.status, 200, await res.clone().text())
  return ((await res.json()) as { access_token: string }).access_token
}

function client(bearer: string) {
  const call = async (method: string, p: string, body?: unknown) => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    return { status: res.status, type: res.headers.get('content-type'), body: text ? JSON.parse(text) : null }
  }
  return {
    get: (p: string) => call('GET', p),
    post: (p: string, body?: unknown) => call('POST', p, body),
    put: (p: string, body?: unknown) => call('PUT', p, body),
    del: (p: string) => call('DELETE', p),
  }
}

let op: ReturnType<typeof client>

before(async () => {
  server = await createServer({
    config: {
      services: ['auth', 'onboard'],
      me: 'mail.example.test',
      http: { main: { host: '127.0.0.1', port: 0 } },
      auth: {
        main: { scrypt_cost: 10, scram_iterations: 4096 },
        directory: { path: path.join(tmp, 'directory.sqlite') },
        bootstrap: { operator: 'root@example.test', password: 'root-password-1' },
      },
      onboard: {
        main: { ipv4: '192.0.2.1' },
        dkim: { dir: keysDir, bits: '1024' },
        doctor: { port25_probe: '' },
        publish: { dir: path.join(tmp, 'dns') },
      },
    },
    services: [
      { ref: dnsServiceRef, impl: dns },
      { ref: dnsAuthorityRef, impl: async () => ({ zone: 'example.test', negativeTtl: 900, dns: nameServers }) },
    ],
    log: { sinks: [{ format: 'json', write: () => {} }] },
  })
  await server.listen()
  base = `http://127.0.0.1:${server.http?.port}`
  op = client(await token('root@example.test', 'root-password-1'))
  assert.equal((await op.put('/api/v1/directory/tenants/acme', { name: 'Acme' })).status, 200)
  assert.equal((await op.put('/api/v1/directory/domains/acme.test', { tenant: 'acme' })).status, 200)
  assert.equal((await op.put('/api/v1/directory/domains/other.test', {})).status, 200)
  for (const [name, roles] of [
    ['boss@acme.test', ['tenant-admin']],
    ['worker@acme.test', []],
  ] as const) {
    const r = await op.post('/api/v1/directory/principals', {
      name,
      emails: [name],
      tenant: 'acme',
      roles,
      password: 'a-long-password',
    })
    assert.equal(r.status, 201, JSON.stringify(r.body))
  }
})
after(async () => {
  await server?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('onboard API', () => {
  test('records for a domain, with a DKIM key once generated', async () => {
    const before = await op.get('/api/v1/onboard/domains/Example.Test/records')
    assert.equal(before.status, 200)
    assert.equal(before.body.domain, 'example.test')
    assert.equal((before.body.records as DnsRecord[]).find((r) => r.id === 'spf')?.value, 'v=spf1 ip4:192.0.2.1 -all')
    assert.ok(!(before.body.records as DnsRecord[]).some((r) => r.id.startsWith('dkim:')))
    const key = await op.post('/api/v1/onboard/domains/example.test/dkim')
    assert.equal(key.status, 201)
    assert.equal(key.body.state, 'active')
    assert.equal(key.body.bits, 1024)
    assert.match(key.body.record.value, /^v=DKIM1; k=rsa; p=/)
    assert.ok(fs.existsSync(path.join(keysDir, 'example.test', `${key.body.selector}.pem`)))
    const after = await op.get('/api/v1/onboard/domains/example.test/records')
    assert.ok((after.body.records as DnsRecord[]).some((r) => r.id === `dkim:${key.body.selector}`))
  })

  test('the doctor reads DNS through the server’s resolver', async () => {
    const records = (await op.get('/api/v1/onboard/domains/example.test/records')).body.records as DnsRecord[]
    dns.set({})
    const empty = (await op.get('/api/v1/onboard/domains/example.test/doctor')).body as DoctorReport
    assert.equal(empty.ok, false)
    assert.equal(empty.checks.find((c) => c.id === 'mx')?.status, 'missing')
    dns.set(
      zoneOf(records, {
        [reverseName('192.0.2.1')]: { PTR: ['mail.example.test'] },
      }),
    )
    const full = (await op.get('/api/v1/onboard/domains/example.test/doctor')).body as DoctorReport
    assert.deepEqual(
      full.checks.filter((c) => c.status !== 'ok' && c.required).map((c) => c.id),
      [],
    )
    assert.equal(full.ok, true)
    assert.equal(full.checks.find((c) => c.id === 'txt:caldavs')?.status, 'ok')
    assert.match(
      full.checks.find((c) => c.id === 'well-known:caldav')?.message as string,
      /^https:\/\/mail\.example\.test\/\.well-known\/caldav /,
    )
  })

  test('the DNS host of a domain, from its zone’s SOA and NS', async () => {
    dns.set({
      'example.test': {
        SOA: [{ nsname: 'art.ns.cloudflare.com', hostmaster: 'dns.cloudflare.com', serial: 1, minttl: 300 }],
        NS: ['art.ns.cloudflare.com', 'bob.ns.cloudflare.com'],
      },
    })
    const res = await op.get('/api/v1/onboard/domains/mail.example.test/dns-host')
    assert.equal(res.status, 200)
    assert.equal(res.body.zone, 'example.test')
    assert.equal(res.body.provider.id, 'cloudflare')
    assert.equal(res.body.provider.publish, true)
    dns.set({ 'example.test': { fail: { code: 'DNS_SERVFAIL' } } })
    const failed = await op.get('/api/v1/onboard/domains/example.test/dns-host')
    assert.equal(failed.status, 502)
    assert.equal(failed.body.type, 'dns-lookup-failed')
  })

  test('DKIM rotation: pending until published, then activated; retired keys stay until retire_after', async () => {
    const keys = async () =>
      (await op.get('/api/v1/onboard/domains/example.test/dkim')).body.keys as {
        selector: string
        state: string
        record: DnsRecord
      }[]
    const first = (await keys())[0] as { selector: string }
    const next = await op.post('/api/v1/onboard/domains/example.test/dkim', { algorithm: 'rsa-sha256' })
    assert.equal(next.status, 201)
    assert.equal(next.body.state, 'pending')
    const refused = await op.post(`/api/v1/onboard/domains/example.test/dkim/${next.body.selector}/activate`)
    assert.equal(refused.status, 409)
    assert.equal(refused.body.type, 'dkim-not-published')
    nameServers.set(zoneOf([next.body.record as DnsRecord]))
    const done = await op.post(`/api/v1/onboard/domains/example.test/dkim/${next.body.selector}/activate`)
    assert.equal(done.status, 200)
    // asked of the zone's name servers only: the resolver caches no "no record" answer for the new key
    const selectorName = (next.body.record as DnsRecord).name
    assert.equal(
      dns.queries.some((q) => q.endsWith(` ${selectorName}`)),
      false,
    )
    assert.deepEqual(
      (done.body.keys as { selector: string; state: string }[]).map((k) => `${k.selector}:${k.state}`),
      [`${next.body.selector}:active`, `${first.selector}:retired`],
    )
    const retired = (await keys()).find((k) => k.state === 'retired') as { keepUntil?: string; record: DnsRecord }
    assert.match(retired.record.purpose, /retired key: mail signed with it is still being verified/)
    assert.equal(retired.record.purposeText.code, 'purpose.dkim.retired')
    assert.equal(retired.record.required, true)
    assert.ok(Date.parse(retired.keepUntil as string) > Date.now() + 6 * 86_400_000)
    assert.equal((await op.del(`/api/v1/onboard/domains/example.test/dkim/${next.body.selector}`)).status, 409)
    const kept = await op.del(`/api/v1/onboard/domains/example.test/dkim/${first.selector}`)
    assert.equal(kept.status, 409)
    assert.equal(kept.body.type, 'key-retiring')
    assert.equal((await op.del('/api/v1/onboard/domains/example.test/dkim/nope')).status, 404)
    assert.equal((await op.post('/api/v1/onboard/domains/example.test/dkim/nope/activate')).status, 404)
    const forced = await op.post('/api/v1/onboard/domains/example.test/dkim', {})
    dns.set({})
    const f = await op.post(`/api/v1/onboard/domains/example.test/dkim/${forced.body.selector}/activate`, {
      force: true,
    })
    assert.equal(f.status, 200)
  })

  test('bad input', async () => {
    assert.equal((await op.post('/api/v1/onboard/domains/example.test/dkim', { algorithm: 'dsa' })).status, 400)
    assert.equal((await op.post('/api/v1/onboard/domains/example.test/dkim', { bits: 1000 })).status, 400)
    assert.equal((await op.get('/api/v1/onboard/domains/not_a_domain/records')).status, 400)
    assert.equal((await op.get('/api/v1/onboard/domains/ghost.test/doctor')).status, 404)
    assert.equal((await op.post('/api/v1/onboard/domains/ghost.test/dkim')).status, 404)
    assert.notEqual(
      (await op.get('/api/v1/onboard/domains/ghost.test/dns-host')).status,
      404,
      'a host name needs no domain',
    )
    assert.equal((await op.get('/api/v1/onboard/domains/%ZZ/records')).status, 400)
    assert.equal((await op.get('/api/v1/onboard/nothing')).status, 404)
    assert.equal((await op.put('/api/v1/onboard/domains/example.test/records')).status, 405)
  })

  test('certificates without ACME', async () => {
    assert.deepEqual((await op.get('/api/v1/onboard/certificates')).body, { certificates: [], orders: [] })
    const order = await op.post('/api/v1/onboard/certificates', { names: ['mail.example.test'] })
    assert.equal(order.status, 503)
    assert.equal(order.body.type, 'acme-disabled')
    assert.equal((await op.post('/api/v1/onboard/certificates', { names: ['bad name'] })).status, 400)
    assert.equal((await op.get('/api/v1/onboard/certificates/orders/x')).status, 503)
    assert.deepEqual((await op.get('/api/v1/onboard/domains/acme.test/certificates')).body, { acme: false, names: [] })
  })

  test('who may call: tenant admins read their own domains; users and strangers nothing', async () => {
    const boss = client(await token('boss@acme.test', 'a-long-password'))
    assert.equal((await boss.get('/api/v1/onboard/domains/acme.test/records')).status, 200)
    assert.equal((await boss.get('/api/v1/onboard/domains/acme.test/dkim')).status, 200)
    assert.equal((await boss.get('/api/v1/onboard/domains/other.test/records')).status, 404)
    assert.equal((await boss.get('/api/v1/onboard/domains/acme.test/certificates')).status, 200)
    assert.equal((await boss.get('/api/v1/onboard/domains/other.test/certificates')).status, 404)
    assert.equal((await boss.get('/api/v1/onboard/domains/unknown.test/records')).status, 404)
    assert.equal((await boss.post('/api/v1/onboard/domains/acme.test/dkim')).status, 403)
    assert.equal((await boss.get('/api/v1/onboard/certificates')).status, 403)
    const worker = client(await token('worker@acme.test', 'a-long-password'))
    assert.equal((await worker.get('/api/v1/onboard/domains/acme.test/records')).status, 403)
    assert.equal((await worker.get('/api/v1/onboard/dns-status')).status, 403)
    assert.equal((await boss.get('/api/v1/onboard/dns-status')).status, 200)
    const anon = await fetch(`${base}/api/v1/onboard/domains/acme.test/records`)
    assert.equal(anon.status, 401)
  })

  test("the install's admin token as a Bearer is an operator credential, as on the core admin mounts", async () => {
    const call = (bearer: string, p = '/api/v1/onboard/certificates') =>
      fetch(`${base}${p}`, { headers: { authorization: `Bearer ${bearer}` } })
    assert.equal(server.adminToken.length, 43)
    const ok = await call(server.adminToken)
    assert.equal(ok.status, 200)
    assert.deepEqual(await ok.json(), { certificates: [], orders: [] })
    assert.equal((await call(server.adminToken, '/api/v1/onboard/domains/other.test/records')).status, 200)
    assert.equal((await call('x'.repeat(43))).status, 401)
    assert.equal((await call(`${server.adminToken}x`)).status, 401)
    // a wrong Bearer is no credential at all, so an operator route stays closed
    assert.equal((await call('x'.repeat(43), '/api/v1/onboard/domains/other.test/records')).status, 401)
  })

  test('cookie sessions need the CSRF token on unsafe methods', async () => {
    const login = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ username: 'root@example.test', password: 'root-password-1' }),
    })
    assert.equal(login.status, 200)
    const cookie = (login.headers.get('set-cookie') as string).split(';')[0] as string
    const { csrfToken } = (await login.json()) as { csrfToken: string }
    const url = `${base}/api/v1/onboard/domains/acme.test/dkim`
    const without = await fetch(url, { method: 'POST', headers: { cookie, origin: base } })
    assert.equal(without.status, 403)
    const withToken = await fetch(url, { method: 'POST', headers: { cookie, origin: base, 'x-csrf-token': csrfToken } })
    assert.equal(withToken.status, 201)
    assert.equal((await fetch(url, { headers: { cookie } })).status, 200)
  })
})

test('config dir: <root>/config when present, else the root; library mode ./config', () => {
  assert.equal(configDirOf(null), path.resolve('config'))
  assert.equal(configDirOf(tmp), tmp)
  fs.mkdirSync(path.join(tmp, 'config'), { recursive: true })
  assert.equal(configDirOf(tmp), path.join(tmp, 'config'))
})
