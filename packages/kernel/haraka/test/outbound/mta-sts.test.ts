import { addressList } from '#core/public-net'
import assert from 'node:assert/strict'
import https from 'node:https'
import { after, before, describe, it } from 'node:test'
import type { KeyValueStore } from '#core'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { testCerts } from '../../../../../conformance/outbound/sink.ts'
import {
  httpsStsFetch,
  kvStsCache,
  MAX_AGE_LIMIT,
  memoryStsCache,
  mxMatches,
  parseStsPolicy,
  parseStsRecord,
  StsResolver,
} from '../../src/outbound/index.ts'

/** A resolver answering after `ms`, or rejecting with the signal's reason when it fires first. */
const slowly = <T>(ms: number, answer: () => T, signal?: AbortSignal): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(answer()), ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(signal.reason)
    })
  })

const POLICY = 'version: STSv1\r\nmode: enforce\r\nmx: mx.example.test\r\nmx: *.backup.test\r\nmax_age: 86400\r\n'

describe('MTA-STS parsing (RFC 8461)', () => {
  it('reads the TXT record id', () => {
    assert.equal(parseStsRecord(['v=STSv1; id=20261129T01;']), '20261129T01')
    assert.equal(parseStsRecord(['v=spf1 -all', 'v=STSv1;id=abc']), 'abc')
    assert.equal(parseStsRecord(['v=STSv1; id=a', 'v=STSv1; id=b']), null)
    assert.equal(parseStsRecord(['v=STSv1; id=bad-id!']), null)
    assert.equal(parseStsRecord(['v=STSv1']), null)
    assert.equal(parseStsRecord([]), null)
  })

  it('parses a policy file', () => {
    const p = parseStsPolicy(POLICY)
    assert.ok(!('error' in p))
    assert.deepEqual([p.mode, p.mx, p.maxAge], ['enforce', ['mx.example.test', '*.backup.test'], 86400])
    assert.equal(p.text.length, 5)
    const capped = parseStsPolicy('version: STSv1\nmode: testing\nmx: a.test\nmax_age: 99999999\n')
    assert.ok(!('error' in capped) && capped.maxAge === MAX_AGE_LIMIT)
    const none = parseStsPolicy('version: STSv1\nmode: none\nmax_age: 60\n')
    assert.ok(!('error' in none) && none.mode === 'none')
  })

  it('refuses bad policies', () => {
    for (const [text, why] of [
      ['version: STSv2\nmode: enforce\nmx: a\nmax_age: 1', /version/],
      ['version: STSv1\nmode: strict\nmx: a\nmax_age: 1', /mode/],
      ['version: STSv1\nmode: enforce\nmx: a\nmax_age: soon', /max_age/],
      ['version: STSv1\nmode: enforce\nmax_age: 1', /no mx/],
      ['version STSv1', /bad line/],
      ['version: STSv1\nmode: none\nmode: enforce\nmx: a.test\nmax_age: 60', /duplicate/i],
      ['version: STSv1\nversion: STSv1\nmode: none\nmax_age: 60', /duplicate/i],
      ['version: STSv1\nmode: none\nmax_age: 60\nmax_age: 120', /duplicate/i],
    ] as const) {
      const p = parseStsPolicy(text)
      assert.ok('error' in p && why.test(p.error), text)
    }
  })

  it('matches MX patterns, one label for a wildcard', () => {
    const pats = ['mx.example.test', '*.backup.test']
    assert.ok(mxMatches(pats, 'MX.example.test.'))
    assert.ok(mxMatches(pats, 'a.backup.test'))
    assert.ok(!mxMatches(pats, 'a.b.backup.test'))
    assert.ok(!mxMatches(pats, 'backup.test'))
    assert.ok(!mxMatches(pats, 'other.test'))
  })
})

describe('StsResolver', () => {
  it("a caller that gives up does not end another caller's lookup of the same domain", async () => {
    const dns = {
      resolve: (_name: string, _type: string, signal?: AbortSignal) =>
        slowly(30, () => ({ records: ['v=STSv1; id=one'], authenticated: false, ttl: 60, nxdomain: false }), signal),
    } as unknown as ConstructorParameters<typeof StsResolver>[0]['dns']
    const sts = new StsResolver({ dns, fetch: async () => POLICY })
    const ac = new AbortController()
    const quitter = sts.lookup('example.test', ac.signal)
    const other = sts.lookup('example.test')
    ac.abort(new Error('gave up'))
    await assert.rejects(quitter, /gave up/)
    assert.equal((await other).policy?.id, 'one')
    await assert.rejects(sts.lookup('example.test', ac.signal), /gave up/)
  })

  const zone = {
    '_mta-sts.example.test': { TXT: ['v=STSv1; id=one'] },
    '_mta-sts.broken.test': { fail: { code: 'DNS_SERVFAIL' as const } },
  }

  it('fetches, caches by id, and refetches when the id changes', async () => {
    const dns = zoneResolver(zone)
    let fetches = 0
    let now = 1_000_000
    const sts = new StsResolver({
      dns,
      fetch: async () => {
        fetches++
        return POLICY
      },
      clock: { now: () => now },
    })
    const a = await sts.lookup('Example.Test')
    assert.equal(a.policy?.id, 'one')
    assert.equal(a.policy?.mode, 'enforce')
    await Promise.all([sts.lookup('example.test'), sts.lookup('example.test')])
    assert.equal(fetches, 1)
    dns.set({ '_mta-sts.example.test': { TXT: ['v=STSv1; id=two'] } })
    assert.equal((await sts.lookup('example.test')).policy?.id, 'two')
    assert.equal(fetches, 2)
    // RFC 8461 §5.1: a cached policy outlives a missing TXT record until max_age
    dns.set({})
    assert.equal((await sts.lookup('example.test')).policy?.id, 'two')
    now += 86_401_000
    assert.equal((await sts.lookup('example.test')).policy, null)
  })

  it('keeps the cached policy when the TXT lookup or the fetch fails, and reports the failure', async () => {
    const dns = zoneResolver(zone)
    let fail = false
    const cache = memoryStsCache()
    const sts = new StsResolver({
      dns,
      cache,
      fetch: async () => {
        if (fail) throw new Error('connection refused')
        return POLICY
      },
    })
    assert.equal((await sts.lookup('broken.test')).policy, null)
    await sts.lookup('example.test')
    dns.set({ '_mta-sts.example.test': { TXT: ['v=STSv1; id=newer'] } })
    fail = true
    const r = await sts.lookup('example.test')
    assert.equal(r.policy?.id, 'one')
    assert.equal(r.failure, 'sts-policy-fetch-error')
    assert.match(r.detail as string, /refused/)
    dns.set({ '_mta-sts.example.test': { fail: { code: 'DNS_TIMEOUT' } } })
    assert.equal((await sts.lookup('example.test')).policy?.id, 'one')
  })

  it('reports an invalid policy', async () => {
    const sts = new StsResolver({ dns: zoneResolver(zone), fetch: async () => 'nonsense' })
    const r = await sts.lookup('example.test')
    assert.deepEqual([r.policy, r.failure], [null, 'sts-policy-invalid'])
  })

  it('shares the cache through the KV service', async () => {
    const map = new Map<string, string>()
    const ttls: number[] = []
    const kv = {
      get: async (k: string) => map.get(k) ?? null,
      set: async (k: string, v: string, ttl?: number) => {
        map.set(k, v)
        ttls.push(ttl ?? 0)
      },
    } as unknown as KeyValueStore
    let fetches = 0
    const make = () =>
      new StsResolver({
        dns: zoneResolver(zone),
        cache: kvStsCache(kv),
        fetch: async () => {
          fetches++
          return POLICY
        },
      })
    await make().lookup('example.test')
    await make().lookup('example.test')
    assert.equal(fetches, 1)
    assert.deepEqual(ttls, [86400])
    assert.ok(map.has('mta-sts:example.test'))
  })

  it('survives a failing cache', async () => {
    const sts = new StsResolver({
      dns: zoneResolver(zone),
      fetch: async () => POLICY,
      cache: { get: () => Promise.reject(new Error('down')), set: () => Promise.reject(new Error('down')) },
    })
    assert.equal((await sts.lookup('example.test')).policy?.mode, 'enforce')
  })
})

describe('httpsStsFetch against a real HTTPS server', () => {
  let server: https.Server
  let port = 0
  const routes: Record<string, (res: import('node:http').ServerResponse) => void> = {}

  before(async () => {
    server = https.createServer({ key: testCerts.key, cert: testCerts.cert }, (req, res) => {
      const host = String(req.headers.host).split(':')[0] as string
      const route = routes[host]
      if (req.url !== '/.well-known/mta-sts.txt' || !route) {
        res.writeHead(404)
        res.end()
        return
      }
      route(res)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    port = (server.address() as import('node:net').AddressInfo).port
  })
  after(() => new Promise<void>((resolve) => server.close(() => resolve())))

  const dns = zoneResolver({
    'mta-sts.example.test': { A: ['127.0.0.1'] },
    'mta-sts.sts.test': { AAAA: ['::1'], A: ['127.0.0.1'] },
    'mta-sts.wrongname.test': { A: ['127.0.0.1'] },
  })
  const fetch = () => httpsStsFetch({ dns, ca: [testCerts.ca], port, allow: addressList(['127.0.0.1', '::1']) })

  it('returns a text/plain policy over verified HTTPS, resolving the host through the DNS service', async () => {
    routes['mta-sts.example.test'] = (res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(POLICY)
    }
    assert.equal(await fetch()('example.test', AbortSignal.timeout(5000)), POLICY)
    const sts = new StsResolver({
      dns: zoneResolver({
        '_mta-sts.example.test': { TXT: ['v=STSv1; id=x'] },
        'mta-sts.example.test': { A: ['127.0.0.1'] },
      }),
      fetch: fetch(),
    })
    assert.equal((await sts.lookup('example.test')).policy?.mx[0], 'mx.example.test')
  })

  it('refuses redirects, other statuses and other media types', async () => {
    routes['mta-sts.sts.test'] = (res) => {
      res.writeHead(301, { location: 'https://elsewhere.test/' })
      res.end()
    }
    await assert.rejects(fetch()('sts.test', AbortSignal.timeout(5000)), /HTTP 301/)
    routes['mta-sts.sts.test'] = (res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(POLICY)
    }
    await assert.rejects(fetch()('sts.test', AbortSignal.timeout(5000)), /content-type/)
    routes['mta-sts.sts.test'] = (res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('x'.repeat(70_000))
    }
    await assert.rejects(fetch()('sts.test', AbortSignal.timeout(5000)), /64 KiB/)
  })

  it('refuses a certificate that does not name mta-sts.<domain>', async () => {
    routes['mta-sts.wrongname.test'] = (res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(POLICY)
    }
    await assert.rejects(fetch()('wrongname.test', AbortSignal.timeout(5000)), /altnames|Hostname/)
  })

  it('never connects to a non-public policy host unless the allow list names it', async () => {
    let asked = false
    routes['mta-sts.example.test'] = (res) => {
      asked = true
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(POLICY)
    }
    const guarded = httpsStsFetch({ dns, ca: [testCerts.ca], port })
    await assert.rejects(guarded('example.test', AbortSignal.timeout(5000)), /not a public address/)
    assert.equal(asked, false)
  })

  it('fails when the host has no address', async () => {
    await assert.rejects(fetch()('unknown.test', AbortSignal.timeout(5000)), /no address/)
    await assert.rejects(httpsStsFetch({ dns })('unknown.test', AbortSignal.timeout(5000)), /no address/)
  })

  it('bounds memoryStsCache size with LRU eviction', async () => {
    const cache = memoryStsCache(2)
    const mk = (id: string) => ({ id, mode: 'enforce' as const, mx: ['a.test'], maxAge: 60, fetchedAt: 0, text: [] })
    await cache.set('a.test', mk('1'))
    await cache.set('b.test', mk('2'))
    // touch a.test so b.test becomes oldest
    assert.equal((await cache.get('a.test'))?.id, '1')
    await cache.set('c.test', mk('3'))
    assert.equal(await cache.get('b.test'), null)
    assert.equal((await cache.get('a.test'))?.id, '1')
    assert.equal((await cache.get('c.test'))?.id, '3')
  })
})
