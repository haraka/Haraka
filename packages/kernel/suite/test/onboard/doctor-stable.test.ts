import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { type DnsResolver, HarakaError } from 'haraka/core'
import { type Zone, zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import {
  type Authority,
  type DnsRecord,
  type DoctorReport,
  domainRecords,
  runDoctor,
  SEEN_WINDOW_MS,
  SeenMemory,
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
const published: Zone = { [DOMAIN]: { TXT: [spf.value] }, [dmarc.name]: { TXT: [dmarc.value] } }
const stale: Zone = { [DOMAIN]: {}, [dmarc.name]: {} }
const authority =
  (zone: Zone = published): (() => Promise<Authority>) =>
  async () => ({ zone: DOMAIN, negativeTtl: 900, dns: zoneResolver(zone) })
const independent = (dns: DnsResolver) => ({ name: '172.31.0.2', dns, local: false })
const onThisMachine = (dns: DnsResolver) => ({ name: '127.0.0.1', dns, local: true })
const T0 = Date.parse('2026-12-30T21:37:00Z')

const base = { domain: DOMAIN, mxHosts: [], addresses: [], mtaStsPolicy: null }
const run = (
  o: Partial<Parameters<typeof runDoctor>[1]> & { dns: DnsResolver },
  records: readonly DnsRecord[] = [spf, dmarc],
) => runDoctor({ ...base, records }, { retryPauseMs: 0, authority: authority(), ...o })
const check = (r: DoctorReport, id: string) => r.checks.find((c) => c.id === id)

/** A resolver that fails a seeded share of its lookups and answers the rest as `zone` does. */
function lossy(zone: Zone, share: number, random: () => number): DnsResolver {
  const inner = zoneResolver(zone)
  return {
    async resolve(name, type, signal) {
      if (random() < share) throw new HarakaError('DNS_TIMEOUT', 'no answer (test resolver)', { temporary: true })
      return inner.resolve(name, type, signal)
    },
  }
}

/** mulberry32: the same seed, the same run. */
function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), a | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('doctor: the same DNS gives the same report', () => {
  test('1000 re-checks against resolvers that answer consistently are identical, row for row', async () => {
    const seen = new SeenMemory()
    const shapes = new Set<string>()
    for (let i = 0; i < 1000; i++) {
      const report = await run({
        dns: zoneResolver(stale),
        resolvers: [onThisMachine(zoneResolver(published)), independent(zoneResolver(stale))],
        seen,
        now: () => T0,
      })
      const { checkedAt, ...rest } = report
      shapes.add(JSON.stringify(rest))
    }
    assert.equal(shapes.size, 1)
  })

  test('a resolver that drops some lookups never makes a record unseen then seen: the verdict stays and visible only ever turns on', async () => {
    const seen = new SeenMemory()
    const random = seeded(11)
    const independentFlaky = independent(lossy(published, 0.4, random))
    const statuses = new Set<string>()
    const visible: boolean[] = []
    for (let i = 0; i < 1000; i++) {
      const report = await run({
        dns: zoneResolver(stale),
        resolvers: [onThisMachine(zoneResolver(published)), independentFlaky],
        seen,
        now: () => T0,
      })
      statuses.add(JSON.stringify([report.ok, report.checks.map((c) => [c.id, c.status])]))
      visible.push(check(report, 'spf')?.visible === true)
    }
    assert.equal(statuses.size, 1)
    const first = visible.indexOf(true)
    assert.ok(first >= 0 && first < 100)
    assert.ok(visible.slice(first).every(Boolean), 'once seen, always seen')
  })

  test('a failed independent lookup does not hand "seen" to this machine’s own resolver', async () => {
    const dead = lossy(published, 1, Math.random)
    const seen = new SeenMemory()
    const report = await run({
      dns: zoneResolver(published),
      resolvers: [onThisMachine(zoneResolver(published)), independent(dead)],
      seen,
      now: () => T0,
    })
    const c = check(report, 'spf')
    assert.deepEqual([c?.status, c?.visible], ['ok', false])
    assert.equal(seen.get(DOMAIN, 'spf', spf.value, T0), undefined)
  })
})

describe('doctor: a record an independent resolver showed stays seen for 15 minutes', () => {
  const seenThenStale = async () => {
    const dns = zoneResolver(published)
    const seen = new SeenMemory()
    let now = T0
    const again = () => run({ dns: zoneResolver(stale), resolvers: [independent(dns)], seen, now: () => now }, [spf])
    const first = await again()
    assert.equal(check(first, 'spf')?.visible, true)
    dns.set(stale)
    return {
      again,
      seen,
      tick: (ms: number) => {
        now += ms
      },
    }
  }

  test('a re-check inside the window says who saw it and when', async () => {
    const { again, tick } = await seenThenStale()
    tick(5 * 60_000)
    const c = check(await again(), 'spf')
    assert.deepEqual([c?.status, c?.visible, c?.propagation], ['ok', true, undefined])
    const view = c?.sources?.find((v) => v.name === '172.31.0.2')
    assert.deepEqual([view?.sight, view?.memory], ['seen', { by: '172.31.0.2', at: new Date(T0).toISOString() }])
  })

  test('after the window it is propagating again', async () => {
    const { again, tick } = await seenThenStale()
    tick(SEEN_WINDOW_MS)
    assert.equal(check(await again(), 'spf')?.visible, true)
    tick(1)
    const c = check(await again(), 'spf')
    assert.deepEqual([c?.status, c?.visible, c?.propagation?.minutes], ['ok', false, 5])
  })

  test('a new expected value starts over', async () => {
    const changed = { ...spf, value: `${spf.value} include:other.test` }
    const seen = new SeenMemory()
    seen.record(DOMAIN, 'spf', spf.value, { by: '172.31.0.2', at: T0 })
    const report = await run(
      {
        dns: zoneResolver(stale),
        resolvers: [independent(zoneResolver(stale))],
        authority: authority({ [DOMAIN]: { TXT: [changed.value] } }),
        seen,
        now: () => T0,
      },
      [changed],
    )
    assert.equal(check(report, 'spf')?.visible, false)
  })

  test('the name servers losing the record is not hidden by the memory', async () => {
    const { seen, tick } = await seenThenStale()
    tick(60_000)
    const report = await run(
      {
        dns: zoneResolver(stale),
        resolvers: [independent(zoneResolver(stale))],
        authority: authority(stale),
        seen,
        now: () => T0 + 60_000,
      },
      [spf],
    )
    const c = check(report, 'spf')
    assert.deepEqual([c?.status, c?.visible, report.ok], ['missing', false, false])
    assert.equal(seen.get(DOMAIN, 'spf', spf.value, T0 + 60_000), undefined)
  })
})

describe('doctor: what stays not ok', () => {
  test('a record the name servers lack is missing, however many resolvers show it', async () => {
    const report = await run(
      {
        dns: zoneResolver(published),
        resolvers: [independent(zoneResolver(published)), { name: '9.9.9.9', dns: zoneResolver(stale), local: false }],
        authority: authority(stale),
      },
      [spf],
    )
    assert.deepEqual([check(report, 'spf')?.status, report.ok], ['missing', false])
  })

  test('right on the name servers while every resolver fails: ok, not visible, no cache note', async () => {
    const dead = lossy(published, 1, Math.random)
    const report = await run({ dns: dead, resolvers: [independent(dead)] }, [spf])
    const c = check(report, 'spf')
    assert.deepEqual([c?.status, c?.visible, c?.propagation], ['ok', false, undefined])
    assert.equal(c?.sources?.[1]?.sight, 'unknown')
  })

  test('a name outside the zone is decided by the resolvers that answered: a failed independent one leaves it ok, not visible', async () => {
    const outside = { ...spf, name: 'mail.elsewhere.test', value: '192.0.2.9', type: 'A' as const, id: 'a:mail' }
    const there = zoneResolver({ 'mail.elsewhere.test': { A: ['192.0.2.9'] } })
    const dead = lossy(published, 1, Math.random)
    const report = await run({ dns: there, resolvers: [onThisMachine(there), independent(dead)] }, [outside])
    const c = check(report, 'a:mail')
    assert.deepEqual([c?.status, c?.visible, report.ok], ['ok', false, true])
  })

  test('a required record the name servers answer wrongly is wrong', async () => {
    const other: Zone = { [DOMAIN]: { TXT: ['v=spf1 -all'] } }
    const report = await run(
      { dns: zoneResolver(stale), resolvers: [independent(zoneResolver(stale))], authority: authority(other) },
      [spf],
    )
    assert.deepEqual([check(report, 'spf')?.status, report.ok], ['wrong', false])
  })
})

describe('SeenMemory', () => {
  test('is bounded: the least recently used record goes first', () => {
    const m = new SeenMemory(2)
    m.record('a.test', 'spf', 'v', { by: '', at: 1 })
    m.record('a.test', 'dmarc', 'v', { by: '', at: 1 })
    assert.ok(m.get('a.test', 'spf', 'v', 2))
    m.record('a.test', 'mx', 'v', { by: '', at: 1 })
    assert.equal(m.get('a.test', 'dmarc', 'v', 2), undefined)
    assert.ok(m.get('a.test', 'spf', 'v', 2))
  })
})
