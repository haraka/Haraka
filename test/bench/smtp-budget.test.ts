import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { body, formatMeasurements, main, measure, message, runAll, session } from '../../bench/smtp/budget.ts'
import { Sink } from '../support/tmp.ts'

describe('bench/smtp budget', () => {
  it('drives whole messages through the engine and hands every body byte on', () => {
    const s = session()
    const msg = body(2048)
    message(s, msg)
    message(s, msg, 100)
    // body minus the terminator and the stuffing dot of the first body line, twice
    assert.equal(s.state.bytes, 2 * (msg.length - 3 - 1))
  })

  it('measures CPU per iteration against a budget and reports', () => {
    // a generous budget: a loaded CI runner can pause a few ms (GC, scheduling) even for a no-op
    const fast = measure('noop', 3, () => {}, 1000)
    assert.equal(fast.ok, true)
    const slow = measure(
      'spin',
      1,
      () => {
        const end = Date.now() + 3
        while (Date.now() < end);
      },
      0.001,
      0,
    )
    assert.equal(slow.ok, false)
    assert.match(
      formatMeasurements([fast, slow, measure('plain', 1, () => {})]),
      /budget 1000 ms ok\n.*OVER\nplain\s+[\d.]+ µs CPU\n$/,
    )
  })

  it('runs every case and exits by the budget verdicts', () => {
    assert.equal(runAll(0.001).length, 5)
    const out = new Sink()
    const code = main(['--scale', '0.001'], out)
    assert.match(out.text, /^node v\d+/)
    assert.match(out.text, /DATA: 1 MB in 64 KiB reads/)
    assert.ok(code === 0 || code === 1)
  })
})
