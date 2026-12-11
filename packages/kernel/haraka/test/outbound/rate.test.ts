import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { formatRate, parseRate, parseSpan, slower, TokenBucket } from '../../src/outbound/index.ts'

describe('rates', () => {
  it('parses counts per unit', () => {
    assert.deepEqual(parseRate('100/s'), { count: 100, perMs: 1000 })
    assert.deepEqual(parseRate(' 1 / minute '), { count: 1, perMs: 60_000 })
    assert.deepEqual(parseRate('5000/h'), { count: 5000, perMs: 3_600_000 })
    assert.deepEqual(parseRate('2/hr'), { count: 2, perMs: 3_600_000 })
    assert.deepEqual(parseRate('500/DAY'), { count: 500, perMs: 86_400_000 })
    for (const bad of ['100', '0/s', '10/fortnight', 'x/s', '-1/s']) assert.throws(() => parseRate(bad), /bad rate/)
  })

  it('formats them back', () => {
    for (const text of ['100/s', '10/min', '5000/h', '500/day']) assert.equal(formatRate(parseRate(text)), text)
    assert.equal(formatRate({ count: 3, perMs: 250 }), '3/250ms')
  })

  it('parses durations in KumoMTA and Haraka spellings', () => {
    assert.equal(parseSpan('90m'), 5_400_000)
    assert.equal(parseSpan('2 hours'), 7_200_000)
    assert.equal(parseSpan('30 minutes'), 1_800_000)
    assert.equal(parseSpan('250ms'), 250)
    assert.equal(parseSpan('45'), 45_000)
    assert.equal(parseSpan(10), 10_000)
    assert.equal(parseSpan(' 2 h '), 7_200_000)
    assert.throws(() => parseSpan(`0${'\t'.repeat(50_000)}0`), /bad duration/)
    assert.throws(() => parseSpan('soon'), /bad duration/)
    assert.throws(() => parseSpan('3 weeks'), /bad duration/)
  })

  it('picks the slower rate', () => {
    const fast = parseRate('100/s')
    const slow = parseRate('10/min')
    assert.equal(slower(fast, slow), slow)
    assert.equal(slower(slow, fast), slow)
    assert.equal(slower(null, fast), fast)
    assert.equal(slower(fast, null), fast)
  })
})

describe('TokenBucket', () => {
  it('bursts 50 ms of a per-second rate, then refills continuously', () => {
    const b = new TokenBucket(parseRate('100/s'), 0)
    for (let i = 0; i < 5; i++) assert.equal(b.take(0), true)
    assert.equal(b.take(0), false)
    assert.equal(b.waitMs(0), 10)
    assert.equal(b.take(10), true)
    assert.equal(b.available(10), 0)
    assert.equal(b.available(1010), 5)
  })

  it('bursts at least one token', () => {
    const b = new TokenBucket(parseRate('3600/h'), 0)
    assert.equal(TokenBucket.capacity(b.rate), 1)
    assert.equal(b.take(0), true)
    assert.equal(b.take(0), false)
    assert.equal(b.waitMs(0), 1000)
    assert.equal(TokenBucket.capacity(parseRate('1/min')), 1)
    assert.equal(TokenBucket.capacity(parseRate('4/s')), 1)
  })

  it('refunds a token and reports when it is full', () => {
    const b = new TokenBucket(parseRate('40/s'), 0)
    b.take(0)
    assert.equal(b.full(0), false)
    b.refund()
    b.refund()
    assert.equal(b.full(0), true)
    assert.equal(b.available(0), 2)
  })

  it('keeps saved tokens up to the new burst when the rate changes', () => {
    const b = new TokenBucket(parseRate('200/s'), 0)
    b.setRate(parseRate('200/s'), 0)
    b.setRate(parseRate('40/s'), 0)
    assert.equal(b.available(0), 2)
    b.take(0)
    b.take(0)
    b.setRate(parseRate('2000/s'), 0)
    assert.equal(b.available(0), 0)
    assert.equal(b.waitMs(0), 1)
  })
})
