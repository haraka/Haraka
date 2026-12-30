import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { type DnsAnswer, type DnsResolver, HarakaError } from 'haraka/core'
import { createRuaLookup, ruaAddresses } from '../../src/dmarc/rua.ts'

describe('the rua addresses of a DMARC record', () => {
  test('several mailto URIs, with size limits, query fields, case and percent-encoding', () => {
    assert.deepEqual(
      ruaAddresses([
        'v=DMARC1; p=none; rua=mailto:a@example.com!10m, MAILTO:B@Example.COM!2G,mailto:c%40example.com?subject=x, https://x.example/r',
      ]),
      ['a@example.com', 'b@example.com', 'c@example.com'],
    )
  })

  test('the tag name in any case and with spaces; a ruf is not a rua', () => {
    assert.deepEqual(ruaAddresses(['v=DMARC1;p=none; RUA = mailto:r@example.com ;ruf=mailto:f@example.com']), [
      'r@example.com',
    ])
    assert.deepEqual(ruaAddresses(['v=DMARC1; p=none; ruf=mailto:f@example.com']), [])
  })

  test('none or two DMARC records, a record of another kind, and a bad escape', () => {
    assert.equal(ruaAddresses(['v=spf1 -all']), null)
    assert.equal(ruaAddresses(['v=DMARC1; rua=mailto:a@example.com', 'v=DMARC1; rua=mailto:b@example.com']), null)
    assert.deepEqual(ruaAddresses(['v=DMARC1; rua=mailto:%zz@example.com,mailto:ok@example.com,mailto:nobody']), [
      'ok@example.com',
    ])
  })

  test('an IDN domain reads as its one key', () => {
    assert.deepEqual(ruaAddresses(['v=DMARC1; rua=mailto:r@xn--bcher-kva.example']), ['r@bücher.example'])
  })
})

const answer = (records: string[], ttl = 300, nxdomain = false): DnsAnswer<string> => ({
  records,
  authenticated: false,
  ttl,
  nxdomain,
})

/** A resolver that answers from a script, and counts the lookups. */
function resolver(script: (n: number) => DnsAnswer<string> | Error) {
  const asked: string[] = []
  const dns = {
    async resolve(name: string) {
      asked.push(name)
      const r = script(asked.length)
      if (r instanceof Error) throw r
      return r
    },
  } as unknown as DnsResolver
  return { dns, asked }
}

describe('the rua lookup', () => {
  test('keeps an answer for the record TTL, and reads _dmarc.<domain>', async () => {
    let now = 1_000_000
    const { dns, asked } = resolver(() => answer(['v=DMARC1; rua=mailto:r@example.com'], 600))
    const rua = createRuaLookup(
      () => dns,
      () => now,
    )
    assert.deepEqual(await rua.lookup('Example.COM'), ['r@example.com'])
    now += 599_000
    assert.deepEqual(await rua.lookup('example.com'), ['r@example.com'])
    assert.deepEqual(asked, ['_dmarc.example.com'])
    now += 2000
    await rua.lookup('example.com')
    assert.equal(asked.length, 2)
  })

  test('a TTL of zero is held for a minute', async () => {
    let now = 0
    const { dns, asked } = resolver(() => answer(['v=DMARC1; rua=mailto:r@example.com'], 0))
    const rua = createRuaLookup(
      () => dns,
      () => now,
    )
    await rua.lookup('example.com')
    now += 30_000
    await rua.lookup('example.com')
    assert.equal(asked.length, 1)
  })

  test('no record is remembered for five minutes', async () => {
    let now = 0
    const { dns, asked } = resolver(() => answer([], 300, true))
    const rua = createRuaLookup(
      () => dns,
      () => now,
    )
    assert.deepEqual(await rua.lookup('example.com'), [])
    now += 200_000
    assert.deepEqual(await rua.lookup('example.com'), [])
    assert.equal(asked.length, 1)
    now += 200_000
    await rua.lookup('example.com')
    assert.equal(asked.length, 2)
  })

  test('a failed lookup keeps the last good addresses; with none it answers nothing and tries again soon', async () => {
    let now = 0
    let fail = false
    const { dns, asked } = resolver(() =>
      fail
        ? new HarakaError('DNS_ESERVFAIL', 'SERVFAIL', { temporary: true })
        : answer(['v=DMARC1; rua=mailto:r@example.com'], 60),
    )
    const rua = createRuaLookup(
      () => dns,
      () => now,
    )
    fail = true
    assert.deepEqual(await rua.lookup('other.example'), [])
    fail = false
    now += 1000
    assert.deepEqual(await rua.lookup('other.example'), [])
    now += 31_000
    assert.deepEqual(await rua.lookup('other.example'), ['r@example.com'])
    fail = true
    now += 600_000
    assert.deepEqual(await rua.lookup('other.example'), ['r@example.com'])
    assert.equal(asked.length, 3)
  })
})
