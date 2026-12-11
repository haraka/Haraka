import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { DnsResolver } from '#core'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import {
  addressLiteral,
  isLocalAddress,
  isSelfAddress,
  resolveHost,
  resolveMx,
  sortMx,
} from '../../src/outbound/index.ts'

describe('resolveMx', () => {
  const dns = zoneResolver({
    'two.test': {
      MX: [
        { exchange: 'b.two.test', priority: 20 },
        { exchange: 'A.Two.Test.', priority: 10 },
      ],
    },
    'null.test': { MX: [{ exchange: '', priority: 0 }] },
    'dotnull.test': { MX: [{ exchange: '.', priority: 0 }] },
    'mixed.test': {
      MX: [
        { exchange: '.', priority: 0 },
        { exchange: 'mx.mixed.test', priority: 5 },
      ],
    },
    'implicit.test': { A: ['192.0.2.1'] },
    'servfail.test': { fail: { code: 'DNS_SERVFAIL' } },
  })

  it('sorts by preference and normalises names', async () => {
    const r = await resolveMx('two.test', dns)
    assert.ok(r.ok)
    assert.deepEqual(
      r.hosts.map((h) => [h.exchange, h.priority, h.fromDns, h.port]),
      [
        ['a.two.test', 10, true, 25],
        ['b.two.test', 20, true, 25],
      ],
    )
    assert.equal(r.implicit, false)
  })

  it('bounces a Null MX with 556 5.1.10 (RFC 7505), never crashing (#3516)', async () => {
    for (const domain of ['null.test', 'dotnull.test']) {
      const r = await resolveMx(domain, dns)
      assert.ok(!r.ok)
      assert.equal(r.failure.permanent, true)
      assert.equal(r.failure.reply.code, 556)
      assert.equal(r.failure.reply.enhanced, '5.1.10')
    }
  })

  it('ignores a `.` entry beside real MX records', async () => {
    const r = await resolveMx('mixed.test', dns)
    assert.ok(r.ok)
    assert.deepEqual(
      r.hosts.map((h) => h.exchange),
      ['mx.mixed.test'],
    )
  })

  it('uses the implicit MX when there is no MX record (RFC 5321 §5.1)', async () => {
    const r = await resolveMx('implicit.test', dns)
    assert.ok(r.ok)
    assert.equal(r.implicit, true)
    assert.deepEqual(
      r.hosts.map((h) => [h.exchange, h.priority]),
      [['implicit.test', 0]],
    )
  })

  it('bounces NXDOMAIN and defers SERVFAIL', async () => {
    const nx = await resolveMx('nowhere.test', dns)
    assert.ok(!nx.ok)
    assert.deepEqual([nx.failure.permanent, nx.failure.reply.enhanced], [true, '5.1.2'])
    const sf = await resolveMx('servfail.test', dns)
    assert.ok(!sf.ok)
    assert.deepEqual([sf.failure.permanent, sf.failure.reply.code, sf.failure.reply.enhanced], [false, 451, '4.4.3'])
  })

  it('defers when the resolver throws anything, even a non-HarakaError', async () => {
    const broken: DnsResolver = {
      resolve: () => {
        throw new TypeError('resolver bug')
      },
    }
    const r = await resolveMx('x.test', broken)
    assert.ok(!r.ok)
    assert.equal(r.failure.permanent, false)
    assert.match(r.failure.reply.lines[0] as string, /resolver bug/)
    const host = await resolveHost('h.test', broken)
    assert.deepEqual([host.ips, host.temporary], [[], true])
  })

  it('takes address literals without DNS', async () => {
    const r = await resolveMx('[192.0.2.7]', dns)
    assert.ok(r.ok)
    assert.deepEqual(
      r.hosts.map((h) => [h.exchange, h.fromDns]),
      [['192.0.2.7', false]],
    )
    assert.equal(addressLiteral('[IPv6:2001:db8::1]'), '2001:db8::1')
    assert.equal(addressLiteral('[not-an-ip]'), null)
    assert.equal(addressLiteral('example.test'), null)
  })

  it('randomises hosts of equal preference', () => {
    const records = [
      { exchange: 'a', priority: 10 },
      { exchange: 'b', priority: 10 },
      { exchange: 'c', priority: 5 },
    ]
    const seq = [0.9, 0.1, 0.5]
    let i = 0
    assert.deepEqual(
      sortMx(records, () => seq[i++] as number).map((r) => r.exchange),
      ['c', 'b', 'a'],
    )
  })
})

describe('resolveHost', () => {
  const dns = zoneResolver({
    'dual.test': { A: ['192.0.2.1'], AAAA: ['2001:db8::1'] },
    'v6.test': { AAAA: ['2001:db8::2'] },
    'flaky.test': { A: ['192.0.2.3'], fail: { code: 'DNS_TIMEOUT', types: ['AAAA'] } },
    'down.test': { fail: { code: 'DNS_SERVFAIL' } },
    'refused.test': { fail: { code: 'DNS_REFUSED' } },
  })

  it('orders families by preference', async () => {
    assert.deepEqual((await resolveHost('dual.test', dns)).ips, ['192.0.2.1', '2001:db8::1'])
    assert.deepEqual((await resolveHost('dual.test', dns, 'prefer-ipv6')).ips, ['2001:db8::1', '192.0.2.1'])
    assert.deepEqual((await resolveHost('dual.test', dns, 'ipv4')).ips, ['192.0.2.1'])
    assert.deepEqual((await resolveHost('dual.test', dns, 'ipv6')).ips, ['2001:db8::1'])
    assert.deepEqual((await resolveHost('v6.test', dns)).ips, ['2001:db8::2'])
  })

  it('keeps the addresses one family gave when the other failed', async () => {
    const r = await resolveHost('flaky.test', dns)
    assert.deepEqual([r.ips, r.temporary, r.error], [['192.0.2.3'], false, null])
  })

  it('reports temporary and permanent lookup failures', async () => {
    const down = await resolveHost('down.test', dns)
    assert.deepEqual([down.ips, down.temporary], [[], true])
    const refused = await resolveHost('refused.test', dns)
    assert.deepEqual([refused.ips, refused.temporary], [[], false])
    const none = await resolveHost('none.test', dns)
    assert.equal(none.temporary, false)
    assert.match(none.error as string, /no A record/)
    assert.deepEqual((await resolveHost('192.0.2.9', dns)).ips, ['192.0.2.9'])
  })

  it('knows local addresses', () => {
    for (const ip of [
      '127.0.0.1',
      '::1',
      '::1%lo0.1',
      '::',
      '0.0.0.0',
      '169.254.1.1',
      'fe80::1',
      'fe80::1%eth0.1',
      'fe80::1%en0-1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
    ]) {
      assert.ok(isLocalAddress(ip), ip)
    }
    for (const ip of ['192.0.2.1', '2001:db8::1', '10.0.0.1']) assert.ok(!isLocalAddress(ip), ip)
  })

  it('GHSA-gv98-v566-q8jf: knows its own addresses, local, on an interface, or IPv4-mapped', () => {
    const nic = (address: string) => ({ address, family: 'IPv4', internal: false }) as never
    const interfaces = { eth0: [nic('192.0.2.25'), nic('2001:DB8::25')], down: undefined }
    for (const ip of ['127.0.0.1', '192.0.2.25', '::ffff:192.0.2.25', '::ffff:c000:219', '2001:db8::25']) {
      assert.ok(isSelfAddress(ip, interfaces), ip)
    }
    assert.ok(!isSelfAddress('192.0.2.26', interfaces))
    assert.ok(!isSelfAddress('192.0.2.26'))
  })
})
