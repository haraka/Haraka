import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { type DnsResolver, HarakaError } from 'haraka/core'
import { type Zone, zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import {
  type Authority,
  type CheckResolver,
  type DnsRecord,
  type DoctorReport,
  domainRecords,
  failing,
  runDoctor,
} from '../../src/onboard/index.ts'
import { client, onboardConfig } from './support.ts'

const DOMAIN = 'example.test'
const all = domainRecords({
  domain: DOMAIN,
  me: 'mail.example.test',
  config: onboardConfig({ main: { ipv4: '192.0.2.1' }, dmarc: { policy: 'quarantine' } }),
  client: client(),
  dkim: [],
})
const spf = all.find((r) => r.id === 'spf') as DnsRecord
const dmarc = all.find((r) => r.id === 'dmarc') as DnsRecord
const inputs = { domain: DOMAIN, records: [spf, dmarc], mxHosts: [], addresses: [], mtaStsPolicy: null }

const published: Zone = { [DOMAIN]: { TXT: [spf.value] }, [dmarc.name]: { TXT: [dmarc.value] } }
/** What a resolver answers from a cache filled before the publish: the names exist (the zone does), the TXT sets do not. */
const stale: Zone = { [DOMAIN]: {}, [dmarc.name]: {} }

/** A resolver that reports, as Unbound does, how long its cached "no such record" has left. */
const cache = (zone: Zone, left = 225): DnsResolver => {
  const inner = zoneResolver(zone)
  return {
    async resolve(name, type, signal) {
      const a = await inner.resolve(name, type, signal)
      return a.records.length ? a : { ...a, ttl: left }
    },
  }
}
const resolver = (name: string, dns: DnsResolver, local = false): CheckResolver => ({ name, dns, local })
const authority =
  (zone: Zone = published, negativeTtl = 900) =>
  async (): Promise<Authority> => ({
    zone: DOMAIN,
    negativeTtl,
    dns: zoneResolver(zone),
  })
const run = (o: Parameters<typeof runDoctor>[1], extra: Partial<typeof inputs> & { publishedAt?: number } = {}) =>
  runDoctor({ ...inputs, ...extra }, { retryPauseMs: 0, ...o })
const check = (r: DoctorReport, id: string) => r.checks.find((c) => c.id === id)

describe('doctor: several sources', () => {
  test('a stale negative cache on this server is a note: the name servers and an independent resolver agree', async () => {
    const report = await run({
      dns: zoneResolver(stale),
      resolvers: [
        resolver('127.0.0.1', cache(stale), true),
        resolver('172.31.0.2', zoneResolver(published)),
        resolver('1.1.1.1', zoneResolver(published)),
      ],
      authority: authority(),
    })
    const spfCheck = check(report, 'spf')
    assert.equal(spfCheck?.status, 'ok')
    assert.deepEqual(spfCheck?.found, [spf.value])
    assert.equal(report.ok, true)
    assert.equal(report.negativeTtl, undefined)
    const views = spfCheck?.sources ?? []
    assert.deepEqual(
      views.map((v) => [v.kind, v.name, v.sight]),
      [
        ['authority', DOMAIN, 'seen'],
        ['resolver', '127.0.0.1', 'missing'],
        ['resolver', '172.31.0.2', 'seen'],
        ['resolver', '1.1.1.1', 'seen'],
      ],
    )
    assert.equal(views[1]?.local, true)
    assert.equal(views[1]?.cachedFor, 225)
  })

  test('the name servers are not asked while every resolver shows the record', async () => {
    const zone = zoneResolver(published)
    const asked = zoneResolver(published)
    const report = await run({
      dns: zone,
      resolvers: [resolver('a', zone), resolver('b', zone)],
      authority: async () => ({ zone: DOMAIN, negativeTtl: 900, dns: asked }),
    })
    assert.equal(report.ok, true)
    assert.equal(check(report, 'spf')?.sources, undefined)
    assert.deepEqual(asked.queries, [])
  })

  test('right after a publish: right on the name servers, propagating, not yet visible', async () => {
    const dns = cache(stale)
    const at = Date.parse('2026-12-30T20:15:48Z')
    const report = await run(
      {
        dns,
        resolvers: [resolver('127.0.0.1', dns, true), resolver('172.31.0.2', cache(stale, 600))],
        authority: authority(),
        now: () => at + 5 * 60_000,
      },
      { publishedAt: at },
    )
    const c = check(report, 'spf')
    assert.equal(c?.status, 'ok')
    assert.deepEqual(c?.found, [spf.value])
    assert.equal(c?.visible, false)
    assert.deepEqual(c?.propagation, { minutes: 10 })
    assert.equal(c?.text, undefined)
    assert.equal(report.ok, true)
    assert.equal(report.negativeTtl, 900)
    assert.equal(report.publishedAt, '2026-12-30T20:15:48.000Z')
  })

  test('without a known publish time the note is the caches’ remaining time', async () => {
    const dns = cache(stale, 225)
    const report = await run({ dns, resolvers: [resolver('172.31.0.2', dns)], authority: authority() })
    assert.deepEqual(check(report, 'spf')?.propagation, { minutes: 4 })
  })

  test('a record unseen for longer than caches can explain is a warning, not a cache note', async () => {
    const dns = cache(stale)
    const at = Date.parse('2026-12-30T20:00:00Z')
    const o = { dns, resolvers: [resolver('172.31.0.2', dns)], authority: authority() }
    const within = await run({ ...o, now: () => at + (900 + 60) * 1000 }, { publishedAt: at })
    assert.equal(check(within, 'spf')?.status, 'ok')
    assert.equal(check(within, 'spf')?.visible, false)
    const late = await run({ ...o, now: () => at + (900 + 61) * 1000 }, { publishedAt: at })
    const c = check(late, 'spf')
    assert.equal(c?.status, 'warn')
    assert.equal(c?.text?.code, 'check.stale')
    assert.equal(c?.propagation, undefined)
    assert.equal(late.ok, true)
  })

  test('this server’s resolver alone seeing the record is enough when it is the only one', async () => {
    const dns = zoneResolver(published)
    const report = await run({ dns, resolvers: [resolver('127.0.0.1', dns, true)], authority: authority() })
    assert.equal(report.ok, true)
  })

  test('a record the name servers lack stays missing', async () => {
    const dns = zoneResolver(stale)
    const report = await run({ dns, resolvers: [resolver('172.31.0.2', dns)], authority: authority(stale) })
    assert.equal(check(report, 'spf')?.status, 'missing')
    assert.equal(report.ok, false)
  })
})

describe('doctor: lookups that fail', () => {
  const failingWith = (code: 'DNS_SERVFAIL' | 'DNS_TIMEOUT' | 'DNS_REFUSED', times = Infinity) => {
    let calls = 0
    const dns: DnsResolver & { calls: () => number } = {
      calls: () => calls,
      async resolve() {
        if (++calls <= times)
          throw new HarakaError(code, `${code} from the fake`, { temporary: code !== 'DNS_REFUSED' })
        return { records: [spf.value], authenticated: false, ttl: 60, nxdomain: false } as never
      },
    }
    return dns
  }

  test('a lookup that times out is asked once more before it is reported', async () => {
    const dns = failingWith('DNS_TIMEOUT', 1)
    const report = await run({ dns: zoneResolver({}), resolvers: [resolver('172.31.0.2', dns)] }, { records: [spf] })
    assert.equal(check(report, 'spf')?.status, 'ok')
    assert.equal(dns.calls(), 2)
  })

  test('a resolver that keeps answering SERVFAIL is unknown, says which lookup and why, and does not fail the check', async () => {
    const bad = failingWith('DNS_SERVFAIL')
    const good = zoneResolver(published)
    const report = await run(
      { dns: good, resolvers: [resolver('9.9.9.9', bad), resolver('172.31.0.2', good)] },
      { records: [spf] },
    )
    const c = check(report, 'spf')
    assert.equal(c?.status, 'ok')
    assert.equal(bad.calls(), 2)
    const view = c?.sources?.find((v) => v.name === '9.9.9.9')
    assert.deepEqual(
      [view?.sight, view?.failure?.code, view?.failure?.lookup],
      ['unknown', 'DNS_SERVFAIL', `TXT ${DOMAIN}`],
    )
  })

  test('every source failing leaves the check unknown: no failure, but the report is not ok', async () => {
    const bad = failingWith('DNS_TIMEOUT')
    const report = await run({ dns: bad, resolvers: [resolver('172.31.0.2', bad)] }, { records: [spf] })
    const c = check(report, 'spf')
    assert.equal(c?.status, 'unknown')
    assert.equal(c?.sources?.[0]?.failure?.code, 'DNS_TIMEOUT')
    assert.equal(failing(c as never), false)
    assert.equal(report.ok, false)
    assert.deepEqual(c?.text, {
      code: 'check.lookup-failed',
      params: { lookup: `TXT ${DOMAIN}`, resolver: '172.31.0.2', reason: { code: 'check.reason.timeout', params: {} } },
    })
  })

  test('a refused query is not retried', async () => {
    const dns = failingWith('DNS_REFUSED')
    await run({ dns: zoneResolver({}), resolvers: [resolver('172.31.0.2', dns)] }, { records: [spf] })
    assert.equal(dns.calls(), 1)
  })

  test('a lookup that the caller aborted is not retried', async () => {
    const dns = failingWith('DNS_TIMEOUT')
    const abort = AbortSignal.abort()
    const report = await runDoctor(
      { ...inputs, records: [spf] },
      { dns: zoneResolver({}), resolvers: [resolver('x', dns)], retryPauseMs: 0 },
      abort,
    )
    assert.equal(check(report, 'spf')?.status, 'unknown')
    assert.equal(dns.calls(), 1)
  })

  test('a re-check asks again: nothing is kept between runs', async () => {
    const zone = zoneResolver(stale)
    const o = { dns: zone, resolvers: [resolver('172.31.0.2', zone)] }
    assert.equal(check(await run(o), 'spf')?.status, 'missing')
    zone.set(published)
    assert.equal(check(await run(o), 'spf')?.status, 'ok')
  })
})
