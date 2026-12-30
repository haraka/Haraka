import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import { describe, test } from 'node:test'
import { mtaStsPolicy } from '#autoconfig'
import type { DnsResolver } from 'haraka/core'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import {
  type DkimKeyFile,
  type DnsRecord,
  type DoctorInputs,
  type RedirectFetcher,
  dkimPublicKey,
  domainRecords,
  reverseName,
  runDoctor,
  tags,
} from '../../src/onboard/index.ts'
import { addressList } from 'haraka/core/public-net'
import { defaultFetchPolicy, policyFetcher } from '../../src/onboard/doctor.ts'
import { client, onboardConfig, zoneOf } from './support.ts'

const pub = (alg: 'rsa' | 'ed25519') =>
  dkimPublicKey(
    alg === 'rsa'
      ? generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey
      : generateKeyPairSync('ed25519').privateKey,
  )
const dkim: DkimKeyFile = {
  domain: 'example.test',
  selector: 'r1',
  algorithm: 'rsa-sha256',
  state: 'active',
  createdAt: 0,
  publicKey: pub('rsa'),
}
const cert = fs.readFileSync(new URL('../../../../../conformance/outbound/fixtures/mx.pem', import.meta.url), 'utf8')
const config = onboardConfig({ main: { ipv4: '192.0.2.1', ipv6: '2001:db8::1' }, dane: { enabled: 'true' } })
const settings = client({ mta_sts: { mode: 'enforce' } })
const records = domainRecords({
  domain: 'example.test',
  me: 'mail.example.test',
  config,
  client: settings,
  dkim: [dkim],
  certificates: new Map([['mail.example.test', cert]]),
})
const policy = mtaStsPolicy(settings.mtaSts) as string
const ptr = {
  [reverseName('192.0.2.1')]: { PTR: ['mail.example.test'] },
  [reverseName('2001:db8::1')]: { PTR: ['mail.example.test.'] },
}
const inputs: DoctorInputs = {
  domain: 'example.test',
  records,
  mxHosts: ['mail.example.test'],
  addresses: ['192.0.2.1', '2001:db8::1'],
  mtaStsPolicy: policy,
}
const served = async () => ({ status: 200, body: policy.replaceAll('\r\n', '\n') })
const authenticated = (dns: DnsResolver): DnsResolver => ({
  resolve: async (name, type, signal) => ({ ...(await dns.resolve(name, type, signal)), authenticated: true }),
})

const statuses = (r: Awaited<ReturnType<typeof runDoctor>>) => Object.fromEntries(r.checks.map((c) => [c.id, c.status]))
const replace = (id: string, f: (r: DnsRecord) => Partial<DnsRecord> | null) =>
  records.flatMap((r) => {
    if (r.id !== id) return [r]
    const next = f(r)
    return next === null ? [] : [{ ...r, ...next }]
  })

describe('doctor', () => {
  test('a zone with every record passes; DANE over DNSSEC is ok', async () => {
    const dns = authenticated(zoneResolver(zoneOf(records, ptr)))
    const report = await runDoctor(inputs, { dns, fetchPolicy: served, now: () => 0 })
    assert.equal(report.checkedAt, '1970-01-01T00:00:00.000Z')
    const bad = report.checks.filter((c) => c.status !== 'ok')
    assert.deepEqual(bad, [])
    assert.equal(report.ok, true)
    assert.ok(report.checks.some((c) => c.id === 'ptr:2001:db8::1'))
  })

  test('an empty zone: every record missing with the record to publish; reverse DNS missing', async () => {
    const report = await runDoctor(inputs, { dns: zoneResolver({}), fetchPolicy: async () => null })
    assert.equal(report.ok, false)
    const mx = report.checks.find((c) => c.id === 'mx')
    assert.equal(mx?.status, 'missing')
    assert.equal(
      mx?.message,
      'No MX record: mail for example.test cannot reach this server. Set MX example.test 10 mail.example.test',
    )
    assert.equal(mx?.fix, '10 mail.example.test')
    assert.equal(statuses(report)['ptr:192.0.2.1'], 'missing')
    assert.equal(statuses(report)['mta-sts-policy'], 'error')
  })

  test('wrong values are named with what to change', async () => {
    const zone = zoneOf(
      [...replace('mx', () => ({ value: '10 mx.elsewhere.test' }))].filter(
        (r) => !['spf', 'dmarc', 'mta-sts', 'tls-rpt', `dkim:${dkim.selector}`].includes(r.id),
      ),
      {
        ...ptr,
        [reverseName('192.0.2.1')]: { PTR: ['host.isp.test'] },
        'example.test': {
          MX: [{ priority: 10, exchange: 'mx.elsewhere.test' }],
          TXT: ['v=spf1 ip4:198.51.100.7 -all'],
        },
        'r1._domainkey.example.test': { TXT: [`v=DKIM1; k=rsa; p=${pub('rsa')}`] },
        '_dmarc.example.test': { TXT: ['v=DMARC1; p=none'] },
        '_mta-sts.example.test': { TXT: ['v=STSv1; id=old'] },
        '_smtp._tls.example.test': { TXT: ['v=TLSRPTv1;'] },
        'mail.example.test': { A: ['198.51.100.9'], AAAA: ['2001:db8::1'] },
        '_submissions._tcp.example.test': { SRV: [{ priority: 0, weight: 1, port: 25, name: 'mail.example.test' }] },
        'autoconfig.example.test': { CNAME: ['other.test'] },
        '_25._tcp.mail.example.test': { TLSA: [{ usage: 3, selector: 1, matchingType: 1, data: new Uint8Array(32) }] },
      },
    )
    const report = await runDoctor(inputs, {
      dns: zoneResolver(zone),
      fetchPolicy: async () => ({ status: 200, body: 'version: STSv1\nmode: testing\n' }),
    })
    const s = statuses(report)
    assert.equal(s.mx, 'wrong')
    assert.match(report.checks.find((c) => c.id === 'mx')?.message as string, /goes to 10 mx\.elsewhere\.test/)
    assert.equal(s.spf, 'wrong')
    assert.equal(s['dkim:r1'], 'wrong')
    assert.equal(s.dmarc, 'warn')
    assert.equal(s['mta-sts'], 'wrong')
    assert.equal(s['tls-rpt'], 'wrong')
    assert.equal(s['a:mail.example.test:192.0.2.1'], 'wrong')
    assert.equal(s['srv:submissions'], 'wrong')
    assert.equal(s.autoconfig, 'wrong')
    assert.equal(s['tlsa:mail.example.test'], 'wrong')
    assert.equal(s['ptr:192.0.2.1'], 'wrong')
    assert.equal(s['mta-sts-policy'], 'wrong')
    assert.equal(report.ok, false)
  })

  test('SPF variants, duplicate records, DKIM key type, DMARC without p, CNAME as A, PTR without FCrDNS', async () => {
    const run = async (extra: Parameters<typeof zoneOf>[1], status = 200) => {
      const base = zoneOf(
        records.filter((r) => r.id !== 'spf' && r.id !== 'dmarc' && r.id !== 'dkim:r1' && r.id !== 'autoconfig'),
        { ...ptr, ...extra },
      )
      return statuses(
        await runDoctor(inputs, { dns: zoneResolver(base), fetchPolicy: async () => ({ status, body: '' }) }),
      )
    }
    const at = (txt: string[]) => ({
      'example.test': { TXT: txt, MX: [{ priority: 10, exchange: 'mail.example.test' }] },
    })
    assert.equal((await run(at(['v=spf1 +all']))).spf, 'wrong')
    assert.equal((await run(at(['v=spf1 all']))).spf, 'wrong')
    assert.equal((await run(at(['v=spf1 include:_spf.host.test -all']))).spf, 'warn')
    assert.equal((await run(at(['v=spf1 ip4:192.0.2.1 ip6:2001:db8::1 a -all']))).spf, 'ok')
    assert.equal((await run(at(['v=spf1 mx -all', 'v=spf1 a -all', 'google-site-verification=x']))).spf, 'wrong')
    const other = await run(
      {
        'r1._domainkey.example.test': { TXT: [`v=DKIM1; k=ed25519; p=${dkim.publicKey}`] },
        '_dmarc.example.test': { TXT: ['v=DMARC1; rua=mailto:x@example.test'] },
        'autoconfig.example.test': { A: ['192.0.2.1'] },
        [reverseName('2001:db8::1')]: { PTR: ['mail.example.test'] },
        'mail.example.test': { A: ['192.0.2.1'], AAAA: [] },
      },
      404,
    )
    assert.equal(other['dkim:r1'], 'wrong')
    assert.equal(other.dmarc, 'wrong')
    assert.equal(other.autoconfig, 'ok')
    assert.equal(other['ptr:2001:db8::1'], 'wrong')
    assert.equal(other['mta-sts-policy'], 'wrong')
    const reject = await run({
      '_dmarc.example.test': { TXT: ['v=DMARC1; p=reject'] },
      'r1._domainkey.example.test': { TXT: [`v=DKIM1; p=${dkim.publicKey.replace(/(.{40})/g, '$1 ')}`] },
      'autoconfig.example.test': { A: ['203.0.113.1'] },
    })
    assert.equal(reject.dmarc, 'ok')
    assert.equal(reject['dkim:r1'], 'ok')
    assert.equal(reject.autoconfig, 'wrong')
  })

  test('DNS lookup failures are unknown, no failure; a resolver without TLSA support is a warning; a TLSA answer without DNSSEC too', async () => {
    const zone = zoneOf(records, { ...ptr, 'example.test': { fail: { code: 'DNS_SERVFAIL', types: ['MX'] } } })
    const plain = zoneResolver(zone)
    const noTlsa: DnsResolver = {
      resolve: async (name, type, signal) => {
        if (type === 'TLSA')
          throw Object.assign(new Error('TLSA lookups need a DNSSEC-aware resolver'), { code: 'DNS_UNSUPPORTED' })
        if (name.endsWith('.in-addr.arpa')) throw new Error('timeout')
        return plain.resolve(name, type, signal)
      },
    }
    const s = statuses(await runDoctor(inputs, { dns: noTlsa, fetchPolicy: served }))
    assert.equal(s.mx, 'unknown')
    assert.equal(s['tlsa:mail.example.test'], 'warn')
    assert.equal(s['ptr:192.0.2.1'], 'unknown')
    const unsigned = statuses(await runDoctor(inputs, { dns: zoneResolver(zoneOf(records, ptr)), fetchPolicy: served }))
    assert.equal(unsigned['tlsa:mail.example.test'], 'warn')
    const ctl = new AbortController()
    ctl.abort()
    const aborted = await runDoctor(
      { ...inputs, mtaStsPolicy: null },
      {
        dns: {
          resolve: async (_n, _t, sig) => {
            sig?.throwIfAborted()
            throw new Error('unreachable')
          },
        },
      },
      ctl.signal,
    )
    assert.ok(aborted.checks.every((c) => c.status === 'unknown'))
    assert.ok(!aborted.checks.some((c) => c.id === 'mta-sts-policy'))
  })

  test('CalDAV/CardDAV: the TXT context path and the well-known redirects (RFC 6764 §4–5)', async () => {
    const dav = 'https://mail.example.test/dav/'
    const zone = (txt: string[]) =>
      zoneResolver(zoneOf(records, { ...ptr, '_caldavs._tcp.example.test': { TXT: txt } }))
    const run = async (txt: string[], answer: Awaited<ReturnType<RedirectFetcher>>) => {
      const report = await runDoctor(
        { ...inputs, davUrl: dav },
        { dns: zone(txt), fetchPolicy: served, fetchRedirect: async () => answer },
      )
      return { s: statuses(report), report }
    }
    const good = await run(['path=/dav/'], { status: 301, location: '/dav/' })
    assert.equal(good.s['txt:caldavs'], 'ok')
    assert.equal(good.s['txt:carddavs'], 'ok')
    assert.equal(good.s['well-known:caldav'], 'ok')
    assert.deepEqual(good.report.checks.find((c) => c.id === 'well-known:carddav')?.found, [dav])
    const wrong = await run(['path=/caldav/'], { status: 302, location: 'https://other.test/dav/' })
    assert.equal(wrong.s['txt:caldavs'], 'wrong')
    assert.match(wrong.report.checks.find((c) => c.id === 'well-known:caldav')?.message as string, /other\.test/)
    const missing = await run(['v=spf1 -all'], { status: 200, location: null })
    assert.equal(missing.s['txt:caldavs'], 'missing')
    assert.equal(missing.s['well-known:caldav'], 'wrong')
    assert.equal((await run([], null)).s['well-known:carddav'], 'error')
    assert.equal(missing.report.ok, true)
  })

  test('the default redirect fetcher reads the redirect without following it', async (t) => {
    const http = await import('node:http')
    const server = http.createServer((req, res) => {
      res.writeHead(req.url === '/.well-known/caldav' ? 301 : 404, { location: '/dav/' })
      res.end('moved')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    const { port } = server.address() as { port: number }
    const r = await runDoctor(
      {
        domain: 'example.test',
        records: [],
        mxHosts: [],
        addresses: [],
        mtaStsPolicy: null,
        davUrl: `http://127.0.0.1:${port}/dav/`,
      },
      { dns: zoneResolver({}) },
    )
    assert.equal(statuses(r)['well-known:caldav'], 'ok')
    assert.equal(statuses(r)['well-known:carddav'], 'wrong')
    const down = await runDoctor(
      {
        domain: 'example.invalid',
        records: [],
        mxHosts: [],
        addresses: [],
        mtaStsPolicy: null,
        davUrl: 'https://example.invalid/dav/',
      },
      { dns: zoneResolver({}), timeoutMs: 2000 },
    )
    assert.equal(statuses(down)['well-known:caldav'], 'error')
  })

  test('the default policy fetcher refuses what it cannot fetch', async () => {
    const r = await runDoctor(
      { domain: 'example.invalid', records: [], mxHosts: [], addresses: [], mtaStsPolicy: policy },
      { dns: zoneResolver({}), timeoutMs: 2000 },
    )
    assert.equal(statuses(r)['mta-sts-policy'], 'error')
  })
})

test('tag lists and reverse names', () => {
  assert.deepEqual(
    [...tags('v=DKIM1; K=rsa; p=AB CD\t EF; junk')],
    [
      ['v', 'DKIM1'],
      ['k', 'rsa'],
      ['p', 'ABCDEF'],
    ],
  )
  assert.equal(reverseName('192.0.2.1'), '1.2.0.192.in-addr.arpa')
  assert.equal(reverseName('2001:db8::1'), '1.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.b.d.0.1.0.0.2.ip6.arpa')
  assert.equal(reverseName('2001:db8:0:0:0:0:0:1'), reverseName('2001:db8::1'))
  assert.equal(reverseName('::1').startsWith('1.0.0.0'), true)
})

test("the default policy fetcher reaches only public addresses (the domain is the request's)", async (t) => {
  const http = await import('node:http')
  let asked = 0
  const server = http.createServer((_req, res) => {
    asked += 1
    res.writeHead(200, { 'content-type': 'text/plain' }).end('version: STSv1')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const { port } = server.address() as { port: number }
  const signal = AbortSignal.timeout(5000)
  for (const url of [`http://127.0.0.1:${port}/x`, `http://localhost:${port}/x`, 'https://169.254.169.254/x'])
    assert.equal(await defaultFetchPolicy(url, signal), null, url)
  assert.equal(asked, 0)
})

test('the policy fetcher reads up to 64 KiB and reports a larger policy as too large', async (t) => {
  const http = await import('node:http')
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    if (req.url === '/cut') res.write('version', () => res.destroy())
    else res.end(req.url === '/big' ? 'x'.repeat(70_000) : 'version: STSv1')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const { port } = server.address() as { port: number }
  const fetchPolicy = policyFetcher({ allow: addressList(['127.0.0.0/8']) })
  const signal = AbortSignal.timeout(5000)
  assert.deepEqual(await fetchPolicy(`http://127.0.0.1:${port}/small`, signal), { status: 200, body: 'version: STSv1' })
  assert.deepEqual(await fetchPolicy(`http://127.0.0.1:${port}/big`, signal), { status: 200, body: null })
  assert.equal(await fetchPolicy(`http://127.0.0.1:${port}/cut`, signal), null)
  const report = await runDoctor(
    { domain: 'example.test', records: [], mxHosts: [], addresses: [], mtaStsPolicy: policy },
    { dns: zoneResolver({}), fetchPolicy: async () => ({ status: 200, body: null }) },
  )
  const check = report.checks.find((c) => c.id === 'mta-sts-policy')
  assert.equal(check?.status, 'wrong')
  assert.match(check?.message ?? '', /larger than 64 KiB/)
})
