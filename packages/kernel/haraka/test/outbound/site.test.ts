import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Destination } from '#queue'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { compileShaping, parseRate, SiteResolver } from '../../src/outbound/index.ts'

const dest = (domain: string, relay: Destination['relay'] = null): Destination => ({
  class: 'remote',
  domain,
  transport: 'smtp',
  relay,
})

/** A resolver answering after `ms`, or rejecting with the signal's reason when it fires first. */
const slowly = <T>(ms: number, answer: () => T, signal?: AbortSignal): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(answer()), ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(signal.reason)
    })
  })

const zone = {
  'a.test': {
    MX: [
      { exchange: 'MX2.shared.test.', priority: 20 },
      { exchange: 'mx1.shared.test', priority: 10 },
    ],
  },
  'b.test': {
    MX: [
      { exchange: 'mx1.shared.test', priority: 5 },
      { exchange: 'mx2.shared.test', priority: 5 },
    ],
  },
  'c.test': { MX: [{ exchange: 'mx.other.test', priority: 10 }] },
  'g.test': { MX: [{ exchange: 'aspmx.l.g.test', priority: 1 }] },
  'workspace.test': { MX: [{ exchange: 'alt1.aspmx.l.g.test', priority: 1 }] },
  'bare.test': { A: ['192.0.2.1'] },
  'broken.test': { fail: { code: 'DNS_SERVFAIL' as const } },
}

const rules = compileShaping([
  {
    version: 1,
    sites: { g: { mx_suffix: ['.g.test'], max_connections: 3 } },
    domains: {
      'own.test': { mx_rollup: false, max_connections: 1 },
      'c.test': { max_message_rate: '1/s' },
      'workspace.test': { max_deliveries_per_connection: 7 },
    },
  },
])

function resolver(now = { t: 0 }, max?: number) {
  const dns = zoneResolver(zone)
  const sites = new SiteResolver({ dns, shaping: () => rules, now: () => now.t, ...(max && { max }) })
  return { dns, sites, now }
}

describe('SiteResolver', () => {
  it("a caller that gives up does not end another caller's lookup of the same domain", async () => {
    const dns = {
      resolve: (_name: string, _type: string, signal?: AbortSignal) =>
        slowly(
          30,
          () => ({
            records: [{ exchange: 'aspmx.l.g.test', priority: 1 }],
            authenticated: false,
            ttl: 60,
            nxdomain: false,
          }),
          signal,
        ),
    } as unknown as ConstructorParameters<typeof SiteResolver>[0]['dns']
    const sites = new SiteResolver({ dns, shaping: () => rules, now: () => 0 })
    const ac = new AbortController()
    const quitter = sites.resolve(dest('slow.test'), ac.signal)
    const other = sites.resolve(dest('slow.test'))
    ac.abort(new Error('gave up'))
    await assert.rejects(quitter, /gave up/)
    assert.equal((await other).id, 'g')
    assert.equal(sites.peek(dest('slow.test'))?.id, 'g')
  })

  it('groups domains with the same MX host set into one site', async () => {
    const { sites } = resolver()
    const a = await sites.resolve(dest('A.test'))
    const b = await sites.resolve(dest('b.test'))
    assert.equal(a.id, 'mx:mx1.shared.test,mx2.shared.test')
    assert.equal(b.id, a.id)
    assert.equal(a.policy, null)
    assert.notEqual((await sites.resolve(dest('c.test'))).id, a.id)
  })

  it('names a provider site by its MX rule', async () => {
    const { sites } = resolver()
    const g = await sites.resolve(dest('g.test'))
    assert.equal(g.id, 'g')
    assert.equal(g.policy?.limits.maxConnections, 3)
    assert.equal(g.provider?.name, 'g')
    assert.equal((await sites.resolve(dest('c.test'))).provider, undefined)
  })

  it('caches for the MX TTL and looks up once for concurrent callers', async () => {
    const { dns, sites, now } = resolver()
    assert.equal(sites.peek(dest('a.test')), undefined)
    await Promise.all([sites.resolve(dest('a.test')), sites.resolve(dest('a.test'))])
    assert.equal(dns.queries.length, 1)
    assert.equal(sites.peek(dest('a.test'))?.id, 'mx:mx1.shared.test,mx2.shared.test')
    now.t = 299_999
    await sites.resolve(dest('a.test'))
    assert.equal(dns.queries.length, 1)
    now.t = 300_000
    assert.equal(sites.peek(dest('a.test')), undefined)
    await sites.resolve(dest('a.test'))
    assert.equal(dns.queries.length, 2)
  })

  it('gives a relay, an address literal, a domain without MX and a failed lookup a site of their own', async () => {
    const { dns, sites, now } = resolver()
    assert.deepEqual(sites.peek(dest('x.test', { host: 'Smart.Test', port: 587 })), {
      id: 'relay:smart.test:587',
      policy: null,
    })
    assert.equal((await sites.resolve(dest('[192.0.2.9]'))).id, 'domain:[192.0.2.9]')
    assert.equal((await sites.resolve(dest('bare.test'))).id, 'domain:bare.test')
    assert.equal((await sites.resolve(dest('nx.test'))).id, 'domain:nx.test')
    assert.equal((await sites.resolve(dest('broken.test'))).id, 'domain:broken.test')
    now.t = 60_000
    assert.equal(sites.peek(dest('broken.test')), undefined)
    assert.ok(sites.peek(dest('bare.test')))
    assert.ok(!dns.queries.includes('MX [192.0.2.9]'))
  })

  it('keeps a domain without rollup apart, with its rule and no lookup', async () => {
    const { dns, sites } = resolver()
    const own = await sites.resolve(dest('own.test'))
    assert.equal(own.id, 'domain:own.test')
    assert.equal(own.policy?.limits.maxConnections, 1)
    assert.equal(dns.queries.length, 0)
  })

  it("applies a rollup domain's rule to every domain of its site", async () => {
    const { sites } = resolver()
    sites.reset()
    await sites.resolve(dest('c.test'))
    const other = await sites.resolve(dest('c.test'))
    assert.deepEqual(other.policy?.limits.maxMessageRate, parseRate('1/s'))
    const g = await sites.resolve(dest('g.test'))
    assert.equal(g.policy?.limits.maxConnections, 3)
    assert.equal(g.policy?.limits.maxDeliveriesPerConnection, 7)
    assert.equal(sites.policyOf('g')?.limits.maxDeliveriesPerConnection, 7)
    assert.equal(sites.policyOf('nowhere'), null)
  })

  it('binds a rollup rule found after a domain of its site was cached', async () => {
    const dns = zoneResolver({ ...zone, 'd.test': { MX: [{ exchange: 'mx.other.test', priority: 1 }] } })
    const sites = new SiteResolver({ dns, shaping: () => rules, now: () => 0 })
    const d = await sites.resolve(dest('d.test'))
    assert.equal(d.policy, null)
    await sites.resolve(dest('c.test'))
    assert.deepEqual(sites.peek(dest('d.test'))?.policy?.limits.maxMessageRate, parseRate('1/s'))
  })

  it('forgets the least recently used domain past its size, and lists domains per site', async () => {
    const { sites } = resolver({ t: 0 }, 2)
    await sites.resolve(dest('a.test'))
    await sites.resolve(dest('b.test'))
    sites.peek(dest('a.test'))
    await sites.resolve(dest('c.test'))
    assert.equal(sites.size, 2)
    assert.equal(sites.peek(dest('b.test')), undefined)
    assert.deepEqual(Object.fromEntries(sites.domains()), {
      'mx:mx1.shared.test,mx2.shared.test': ['a.test'],
      'mx:mx.other.test': ['c.test'],
    })
  })
})
