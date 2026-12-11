import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { banKey, cidrText, contains, isSingleKey, parseAddress, parseCidr } from '../../src/ban/address.ts'

const addr = (s: string) => parseAddress(s) ?? assert.fail(`unparsable ${s}`)
const cidr = (s: string) => parseCidr(s) ?? assert.fail(`unparsable ${s}`)

describe('parseAddress', () => {
  test('IPv4 and IPv6', () => {
    assert.deepEqual(parseAddress('192.0.2.1'), { family: 4, bytes: [192, 0, 2, 1] })
    assert.deepEqual(parseAddress('2001:db8::1')?.bytes, [0x20, 0x01, 0x0d, 0xb8, ...Array(11).fill(0), 1])
    assert.deepEqual(parseAddress('::')?.bytes, Array(16).fill(0))
    assert.deepEqual(parseAddress('1:2:3:4:5:6:7:8')?.bytes, [0, 1, 0, 2, 0, 3, 0, 4, 0, 5, 0, 6, 0, 7, 0, 8])
  })

  test('brackets and a zone id are stripped', () => {
    assert.equal(banKey(addr('[2001:db8::1]')), '2001:db8::/64')
    assert.equal(banKey(addr('fe80::1%eth0')), 'fe80::/64')
  })

  test('IPv4-mapped IPv6 becomes IPv4, dotted or hex', () => {
    assert.deepEqual(parseAddress('::ffff:192.0.2.1'), { family: 4, bytes: [192, 0, 2, 1] })
    assert.deepEqual(parseAddress('::ffff:c000:201'), { family: 4, bytes: [192, 0, 2, 1] })
    assert.equal(parseAddress('64:ff9b::192.0.2.1')?.family, 6)
  })

  test('empty or unparsable is null', () => {
    for (const s of ['', 'unknown', '192.0.2', '2001:db8::1::2', '/var/run/sock']) assert.equal(parseAddress(s), null)
  })
})

describe('parseCidr', () => {
  test('a bare address is one host', () => {
    assert.equal(cidr('192.0.2.1').prefix, 32)
    assert.equal(cidr('2001:db8::1').prefix, 128)
  })

  test('prefixes, and bad ones', () => {
    assert.equal(cidr('192.0.2.0/24').prefix, 24)
    assert.equal(cidr('2001:db8::/48').prefix, 48)
    for (const s of [
      '192.0.2.0/33',
      '2001:db8::/129',
      '192.0.2.0/x',
      '192.0.2.0/24/1',
      'nope/8',
      '::ffff:192.0.2.0/95',
    ])
      assert.equal(parseCidr(s), null, s)
  })

  test('an IPv4-mapped prefix counts within the IPv4 part', () => {
    assert.deepEqual(parseCidr('::ffff:192.0.2.0/120'), { family: 4, bytes: [192, 0, 2, 0], prefix: 24 })
  })
})

test('contains', () => {
  assert.ok(contains(cidr('192.0.2.0/24'), addr('192.0.2.200')))
  assert.ok(!contains(cidr('192.0.2.0/24'), addr('192.0.3.1')))
  assert.ok(contains(cidr('10.0.0.0/9'), addr('10.127.255.255')))
  assert.ok(!contains(cidr('10.0.0.0/9'), addr('10.128.0.0')))
  assert.ok(contains(cidr('0.0.0.0/0'), addr('203.0.113.9')))
  assert.ok(!contains(cidr('::/0'), addr('203.0.113.9')))
  assert.ok(contains(cidr('2001:db8::/32'), addr('2001:db8:ffff::1')))
  assert.ok(contains(cidr('::1'), addr('::1')))
  assert.ok(!contains(cidr('::1'), addr('::2')))
})

test('banKey: IPv4 as is, IPv6 by /64 in RFC 5952 form', () => {
  assert.equal(banKey(addr('192.0.2.1')), '192.0.2.1')
  assert.equal(banKey(addr('2001:DB8:0:1:aaaa::1')), '2001:db8:0:1::/64')
  assert.equal(banKey(addr('2001:db8:0:1:ffff:ffff:ffff:ffff')), '2001:db8:0:1::/64')
})

test('cidrText masks host bits', () => {
  assert.equal(cidrText(cidr('192.0.2.77/24')), '192.0.2.0/24')
  assert.equal(cidrText(cidr('10.255.0.1/9')), '10.128.0.0/9')
  assert.equal(cidrText(cidr('2001:db8:1234::1/36')), '2001:db8:1000::/36')
})

test('isSingleKey: an IPv4 host, or an IPv6 prefix of /64 or longer', () => {
  assert.ok(isSingleKey(cidr('192.0.2.1')))
  assert.ok(!isSingleKey(cidr('192.0.2.0/31')))
  assert.ok(isSingleKey(cidr('2001:db8::/64')))
  assert.ok(isSingleKey(cidr('2001:db8::1/96')))
  assert.ok(!isSingleKey(cidr('2001:db8::/63')))
})
