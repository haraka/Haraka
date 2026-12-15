import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { dnsServiceRef } from 'haraka/core'
import { closedPort } from '@haraka/testing'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { type FakeCloudflare, startFakeCloudflare } from '../../../../../conformance/admin/dns/cloudflare.ts'
import { type FakeRoute53, type FakeZone, startFakeRoute53 } from '../../../../../conformance/admin/dns/route53.ts'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import {
  cloudflareProvider,
  dnsProvidersRef,
  type ProviderCredentials,
  route53Provider,
} from '../../src/onboard/index.ts'

// Publishing through the real server: tenant-scoped credentials, the plan, conflicts, the writes, against local fakes.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-onboard-publish-'))
const AWS_KEY = 'AKIAACMEACMEACME1234'
const AWS_SECRET = 'acmeSecret/acmeSecret+0123456789'
const CF_TOKEN = 'operator-token-0123456789abc'
const soa = (nsname: string) => [{ nsname, hostmaster: 'h.example', serial: 1, minttl: 300 }]
const dns = zoneResolver({
  'acme.test': { SOA: soa('ns-1.awsdns-01.org'), NS: ['ns-1.awsdns-01.org'] },
  'beta.test': { SOA: soa('ns-2.awsdns-02.org'), NS: ['ns-2.awsdns-02.org'] },
  'op.test': { SOA: soa('ada.ns.cloudflare.com'), NS: ['ada.ns.cloudflare.com'] },
  'daddy.test': { SOA: soa('ns01.domaincontrol.com'), NS: ['ns01.domaincontrol.com'] },
})
let acmeZone: FakeZone
let r53: FakeRoute53
let cf: FakeCloudflare
let server: Server
let base: string

async function login(username: string, password: string) {
  const res = await fetch(`${base}/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  assert.equal(res.status, 200)
  const bearer = ((await res.json()) as { access_token: string }).access_token
  return async (method: string, p: string, body?: unknown) => {
    const r = await fetch(`${base}/api/v1/onboard${p}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await r.text()
    return { status: r.status, body: text ? JSON.parse(text) : null, text }
  }
}

let op: Awaited<ReturnType<typeof login>>
let acme: Awaited<ReturnType<typeof login>>
let beta: Awaited<ReturnType<typeof login>>

before(async () => {
  acmeZone = {
    id: 'ZACME',
    name: 'acme.test',
    sets: [
      { name: 'acme.test.', type: 'MX', ttl: 300, values: ['1 aspmx.l.google.com.'] },
      { name: 'acme.test.', type: 'TXT', ttl: 300, values: ['"v=spf1 include:_spf.google.com ~all"'] },
      { name: 'autoconfig.acme.test.', type: 'A', ttl: 300, values: ['198.51.100.7'] },
      { name: '_smtp._tls.acme.test.', type: 'TXT', ttl: 300, values: ['"v=TLSRPTv1; rua=mailto:tls@elsewhere.test"'] },
    ],
  }
  r53 = await startFakeRoute53({
    accessKeyId: AWS_KEY,
    zones: [acmeZone, { id: 'ZBETA', name: 'beta.test', sets: [] }],
  })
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
        doctor: { timeout: '1s', port25_probe: `127.0.0.1:${await closedPort()}` },
      },
    },
    services: [
      { ref: dnsServiceRef, impl: dns },
      {
        ref: dnsProvidersRef,
        impl: (c: ProviderCredentials) =>
          c.provider === 'cloudflare' ? cloudflareProvider(c, cf.url) : route53Provider(c, r53.url),
      },
    ],
    log: { sinks: [{ format: 'json', write: () => {} }] },
  })
  await server.listen()
  base = `http://127.0.0.1:${server.http?.port}`
  op = await login('root@op.test', 'root-password-1')
  const call = async (method: string, p: string, body: unknown) => {
    const r = await op(method, `/../directory${p}`, body)
    assert.ok(r.status < 300, `${p}: ${r.text}`)
  }
  for (const t of ['acme', 'beta']) {
    await call('PUT', `/tenants/${t}`, { name: t })
    await call('PUT', `/domains/${t}.test`, { tenant: t })
    await call('POST', '/principals', {
      name: `boss@${t}.test`,
      emails: [`boss@${t}.test`],
      tenant: t,
      roles: ['tenant-admin'],
      password: 'a-long-password',
    })
  }
  await call('PUT', '/domains/op.test', {})
  await call('PUT', '/domains/daddy.test', {})
  acme = await login('boss@acme.test', 'a-long-password')
  beta = await login('boss@beta.test', 'a-long-password')
})
after(async () => {
  await server?.close()
  await r53?.close()
  await cf?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

const keys = { provider: 'route53', mode: 'keys', accessKeyId: AWS_KEY, secretAccessKey: AWS_SECRET }

test('credentials: checked against the host, sealed at rest, never shown back', async () => {
  const info = await acme('GET', '/domains/acme.test/publish')
  assert.equal(info.status, 200)
  assert.equal(info.body.host.provider.id, 'route53')
  assert.equal(info.body.credentials, null)
  assert.match(info.body.policy, /route53:ChangeResourceRecordSets/)
  assert.match(info.body.policy, /hostedzone\/YOUR_HOSTED_ZONE_ID/)
  const wrongKey = await acme('PUT', '/domains/acme.test/publish/credentials', {
    ...keys,
    accessKeyId: 'AKIAWRONGWRONGWRONG1',
  })
  assert.deepEqual([wrongKey.status, wrongKey.body.type], [400, 'credentials-rejected'], wrongKey.text)
  const wrongHost = await acme('PUT', '/domains/acme.test/publish/credentials', {
    provider: 'cloudflare',
    token: CF_TOKEN,
  })
  assert.deepEqual([wrongHost.status, wrongHost.body.type], [400, 'invalid-request'])
  const bad = await acme('PUT', '/domains/acme.test/publish/credentials', { ...keys, secretAccessKey: 'short' })
  assert.deepEqual([bad.status, bad.body.type], [400, 'invalid-request'])
  const saved = await acme('PUT', '/domains/acme.test/publish/credentials', {
    ...keys,
    hostedZoneId: '/hostedzone/ZACME',
  })
  assert.equal(saved.status, 200, saved.text)
  assert.equal(saved.body.credentials.accessKeyId, 'AKIA…1234')
  assert.ok(!saved.text.includes(AWS_SECRET) && !saved.text.includes(AWS_KEY))
  const again = await acme('GET', '/domains/acme.test/publish')
  assert.equal(again.body.credentials.hostedZoneId, 'ZACME')
  assert.doesNotMatch(again.body.policy, /ListHostedZonesByName/)
  assert.ok(!again.text.includes(AWS_SECRET))
  const file = path.join(tmp, 'dns', 'credentials.json')
  const onDisk = fs.readFileSync(file, 'utf8')
  assert.ok(!onDisk.includes(AWS_SECRET))
  assert.match(onDisk, /"sealed": "enc1:/)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
})

test("tenants: another tenant's domain is 404, and its credentials serve only its own domains", async () => {
  for (const [m, p] of [
    ['GET', '/domains/acme.test/publish'],
    ['PUT', '/domains/acme.test/publish/credentials'],
    ['DELETE', '/domains/acme.test/publish/credentials'],
    ['POST', '/domains/acme.test/publish/preview'],
    ['POST', '/domains/acme.test/publish'],
  ] as const)
    assert.equal((await beta(m, p, m === 'PUT' ? keys : undefined)).status, 404, `${m} ${p}`)
  // beta.test is on the same host, but acme's key is acme's
  const none = await beta('POST', '/domains/beta.test/publish/preview')
  assert.deepEqual([none.status, none.body.type], [409, 'credentials-required'])
  assert.equal((await op('POST', '/domains/beta.test/publish/preview')).status, 409)
  // the operator works on acme.test with acme's credentials; operator credentials are for domains without a tenant
  assert.equal((await op('POST', '/domains/acme.test/publish/preview')).status, 200)
  assert.equal((await op('POST', '/domains/op.test/publish/preview')).body.type, 'credentials-required')
  assert.equal(
    (await op('PUT', '/domains/op.test/publish/credentials', { provider: 'cloudflare', token: CF_TOKEN })).status,
    200,
  )
  assert.equal((await op('POST', '/domains/op.test/publish/preview')).status, 200)
  assert.equal((await beta('POST', '/domains/beta.test/publish/preview')).status, 409)
})

test("the server's own AWS identity (mode role) is the operator's: a tenant admin brings keys", async () => {
  const role = { provider: 'route53', mode: 'role' }
  const refused = await beta('PUT', '/domains/beta.test/publish/credentials', role)
  assert.deepEqual([refused.status, refused.body.type], [403, 'forbidden'], refused.text)
  assert.equal((await beta('GET', '/domains/beta.test/publish')).body.credentials, null)
  // the operator may: this one is refused only because op.test is on Cloudflare
  const operator = await op('PUT', '/domains/op.test/publish/credentials', role)
  assert.deepEqual([operator.status, operator.body.type], [400, 'invalid-request'], operator.text)
})

test('preview, then publish: conflicts stay as they are unless accepted', async () => {
  const preview = await acme('POST', '/domains/acme.test/publish/preview')
  assert.equal(preview.status, 200, preview.text)
  const kind = (id: string) => preview.body.changes.find((c: { id: string }) => c.id === id)?.kind
  assert.deepEqual(['mx', 'spf', 'dmarc', 'autoconfig', 'tls-rpt'].map(kind), [
    'conflict',
    'conflict',
    'create',
    'conflict',
    'conflict',
  ])
  const reason = (id: string) => preview.body.changes.find((c: { id: string }) => c.id === id)?.reason
  assert.match(
    reason('tls-rpt'),
    /^_smtp\._tls\.acme\.test has TXT v=TLSRPTv1; rua=mailto:tls@elsewhere\.test\. Replacing/,
  )
  assert.match(reason('autoconfig'), /a CNAME shares its name with no other record/)
  const spf = preview.body.changes.find((c: { id: string }) => c.id === 'spf')
  assert.equal(spf.value, 'v=spf1 include:_spf.google.com ip4:192.0.2.1 ~all')
  const bad = await acme('POST', '/domains/acme.test/publish', { accept: 'spf' })
  assert.equal(bad.status, 400)
  const done = await acme('POST', '/domains/acme.test/publish', { accept: ['spf', 'autoconfig'] })
  assert.equal(done.status, 200, done.text)
  assert.equal(done.body.report.domain, 'acme.test')
  const set = (name: string, type: string) => acmeZone.sets.find((s) => s.name === name && s.type === type)?.values
  assert.deepEqual(set('acme.test.', 'MX'), ['1 aspmx.l.google.com.'])
  assert.equal(set('autoconfig.acme.test.', 'A'), undefined)
  assert.deepEqual(set('autoconfig.acme.test.', 'CNAME'), ['mail.op.test.'])
  assert.deepEqual(set('_smtp._tls.acme.test.', 'TXT'), ['"v=TLSRPTv1; rua=mailto:tls@elsewhere.test"'])
  assert.deepEqual(set('acme.test.', 'TXT'), [`"${spf.value}"`])
  assert.deepEqual(set('_dmarc.acme.test.', 'TXT'), [
    '"v=DMARC1; p=quarantine; adkim=r; aspf=r; rua=mailto:postmaster@acme.test"',
  ])
  const after = await acme('POST', '/domains/acme.test/publish/preview')
  const kinds = new Set(after.body.changes.map((c: { kind: string }) => c.kind))
  assert.deepEqual(
    [...kinds].sort(),
    ['conflict', 'manual', 'unchanged'],
    JSON.stringify(after.body.changes.filter((c: { kind: string }) => c.kind === 'update')),
  )
  const ledger = JSON.parse(fs.readFileSync(path.join(tmp, 'dns', 'published.json'), 'utf8'))
  assert.ok(ledger['acme.test'].includes(`TXT acme.test ${spf.value}`))
})

test('the latest reports: scoped per tenant, kept on disk, counted in the metrics without domain names', async () => {
  for (const d of ['acme.test', 'beta.test', 'op.test'])
    assert.equal((await op('GET', `/domains/${d}/doctor`)).status, 200)
  const status = async (call: typeof op) => {
    const r = await call('GET', '/dns-status')
    assert.equal(r.status, 200, r.text)
    return r.body.domains.map((d: { domain: string; tenant: string | null }) => `${d.domain}:${d.tenant}`)
  }
  assert.deepEqual(await status(acme), ['acme.test:acme'])
  assert.deepEqual(await status(beta), ['beta.test:beta'])
  assert.deepEqual(await status(op), ['acme.test:acme', 'beta.test:beta', 'op.test:null'])
  const all = (await op('GET', '/dns-status')).body.domains
  // the probe's port is closed: outbound SMTP looks blocked, a warning on every domain
  assert.ok(
    all.every((d: { checks: { id: string; status: string }[] }) =>
      d.checks.some((c) => c.id === 'port25' && c.status === 'warn'),
    ),
  )
  assert.ok(
    all.every((d: { ok: boolean; checks: { status: string }[] }) => !d.ok && d.checks.every((c) => c.status !== 'ok')),
  )
  assert.equal((await acme('GET', '/domains/beta.test/report')).status, 404)
  const report = await beta('GET', '/domains/beta.test/report')
  assert.equal(report.body.report.domain, 'beta.test')
  assert.equal((await op('GET', '/domains/daddy.test/report')).body.report, null)
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'dns', 'reports.json'), 'utf8'))
  assert.ok(saved.reports.some((r: { domain: string }) => r.domain === 'beta.test'))
  const metrics = await (await fetch(`${base}/api/v1/metrics`)).text()
  const missing = Number(/^haraka_dns_checks\{status="missing"\} (\d+)$/m.exec(metrics)?.[1])
  assert.ok(
    missing > 0,
    metrics
      .split('\n')
      .filter((l) => l.includes('dns'))
      .join('\n'),
  )
  assert.doesNotMatch(
    metrics
      .split('\n')
      .filter((l) => l.startsWith('haraka_dns'))
      .join('\n'),
    /acme|beta|domain=/,
  )
})

test('hosts without an API, and forgetting credentials', async () => {
  const daddy = await op('POST', '/domains/daddy.test/publish/preview')
  assert.deepEqual([daddy.status, daddy.body.type], [409, 'publish-unsupported'])
  const info = await op('GET', '/domains/daddy.test/publish')
  assert.deepEqual([info.body.host.provider.id, info.body.policy, info.body.credentials], ['godaddy', null, null])
  assert.equal((await acme('DELETE', '/domains/acme.test/publish/credentials')).status, 204)
  assert.equal((await acme('POST', '/domains/acme.test/publish/preview')).body.type, 'credentials-required')
})
