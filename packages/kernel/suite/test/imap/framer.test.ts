import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import fc from 'fast-check'
import { createFramer, defaultFramerLimits } from '../../src/imap/framer.ts'
import { type Decide, drive, enc, frame, normalise, split } from './support/drive.ts'

const line = (bytes: string) => ({ type: 'line', bytes })
const end = { type: 'command-end' }
const announced = (tag: string | null, size: number, sync = true, binary = false) => ({
  type: 'literal-announced',
  tag,
  size,
  sync,
  binary,
})
const literal = (bytes: string) => ({ type: 'literal', bytes })
const error = (reason: string, tag: string | null) => ({ type: 'error', reason, tag })

describe('framer: lines and literals', () => {
  test('one line per command, CRLF removed', () => {
    assert.deepEqual(frame('a NOOP\r\nb LOGOUT\r\n'), [line('a NOOP'), end, line('b LOGOUT'), end])
  })

  test('a bare LF ends a line', () => {
    assert.deepEqual(frame('a NOOP\n'), [line('a NOOP'), end])
  })

  test('a sync literal is announced, then delivered buffered, then the line continues', () => {
    assert.deepEqual(frame('A1 LOGIN {4}\r\nuser pass\r\n'.replace('user pass', 'fred {3}\r\nbar')), [
      line('A1 LOGIN {4}'),
      announced('A1', 4),
      literal('fred'),
      line(' {3}'),
      announced('A1', 3),
      literal('bar'),
      line(''),
      end,
    ])
  })

  test('non-sync and binary literals', () => {
    assert.deepEqual(frame('a APPEND x ~{3+}\r\n\0\r\n\r\n'), [
      line('a APPEND x ~{3+}'),
      announced('a', 3, false, true),
      literal('\0\r\n'),
      line(''),
      end,
    ])
  })

  test('a zero-length literal needs no bytes', () => {
    assert.deepEqual(frame('a LOGIN {0}\r\n'), [line('a LOGIN {0}'), announced('a', 0), literal('')])
  })

  test('a marker inside a quoted string is not a literal', () => {
    assert.deepEqual(frame('a X "q{5}\r\n'), [line('a X "q{5}'), end])
    assert.deepEqual(frame('a X "q\\"{5}\r\n'), [line('a X "q\\"{5}'), end])
    assert.deepEqual(frame('a X "q\\\\" {1}\r\nz\r\n'), [
      line('a X "q\\\\" {1}'),
      announced('a', 1),
      literal('z'),
      line(''),
      end,
    ])
  })

  test('text that only looks like a marker is a line', () => {
    for (const s of ['a {}', 'a {+}', 'a }', 'a {1x}', 'a x}', '}']) assert.deepEqual(frame(`${s}\r\n`), [line(s), end])
  })

  test('literals above the threshold stream as chunks', () => {
    const framer = createFramer({ ...defaultFramerLimits, streamThreshold: 4 })
    const events = drive(framer, [enc('a APPEND m {8}\r\nabc'), enc('defgh\r\n')])
    assert.deepEqual(events.slice(2, 4), [
      { type: 'literal-chunk', bytes: enc('abc'), final: false },
      { type: 'literal-chunk', bytes: enc('defgh'), final: true },
    ])
    assert.deepEqual(normalise(events).slice(-2), [line(''), end])
  })

  test('the tag is null when the first token is not a valid tag', () => {
    assert.deepEqual(frame(' x {1}\r\nz\r\n').slice(1, 2), [announced(null, 1)])
    assert.deepEqual(frame('a+b X {1}\r\nz\r\n').slice(1, 2), [announced(null, 1)])
    assert.deepEqual(frame('ab{1}\r\nz\r\n').slice(1, 2), [announced(null, 1)])
  })
})

describe('framer: pausing and decisions', () => {
  test('stops after each command and resumes on the next push', () => {
    const framer = createFramer(defaultFramerLimits)
    assert.deepEqual(normalise(framer.push(enc('a NOOP\r\nb NOOP\r\nc'))), [line('a NOOP'), end])
    assert.equal(framer.buffered, 9)
    assert.deepEqual(normalise(framer.push(new Uint8Array(0))), [line('b NOOP'), end])
    assert.deepEqual(framer.push(new Uint8Array(0)), [])
    assert.equal(framer.buffered, 1)
    assert.deepEqual(normalise(framer.push(enc(' NOOP\r\n'))), [line('c NOOP'), end])
    assert.equal(framer.buffered, 0)
  })

  test('holds bytes until the literal is decided', () => {
    const framer = createFramer(defaultFramerLimits)
    assert.equal(framer.push(enc('a X {1+}\r\nz\r\n')).length, 2)
    assert.deepEqual(framer.push(enc('b NOOP\r\n')), [])
    framer.acceptLiteral()
    assert.deepEqual(normalise(framer.push(new Uint8Array(0))), [literal('z'), line(''), end])
  })

  test('a decision without an announcement is a programming error', () => {
    const framer = createFramer(defaultFramerLimits)
    assert.throws(() => framer.acceptLiteral(), /no literal/)
    assert.throws(() => framer.rejectLiteral(), /no literal/)
  })

  test('a rejected sync literal ends the command: the next line is a new command', () => {
    assert.deepEqual(
      frame('a APPEND m {5}\r\nb NOOP\r\n', {}, () => false),
      [line('a APPEND m {5}'), announced('a', 5), line('b NOOP'), end],
    )
  })

  test('a rejected non-sync literal is swallowed with the rest of its command', () => {
    const input = 'a APPEND m {5+}\r\nhello {3+}\r\nxyz (more) {2}\r\nb NOOP\r\n'
    assert.deepEqual(
      frame(input, {}, () => false),
      [line('a APPEND m {5+}'), announced('a', 5, false), line('b NOOP'), end],
    )
    assert.deepEqual(frame('a APPEND m {1+}\r\nz\r\nb NOOP\r\n', {}, () => false).slice(2), [line('b NOOP'), end])
  })
})

describe('framer: modes', () => {
  test('idle: DONE in any case, then back to command mode', () => {
    const framer = createFramer(defaultFramerLimits)
    framer.setMode('idle')
    const events = drive(framer, [enc('nope {1}\r\ndone\r\na NOOP\r\n')])
    assert.deepEqual(normalise(events), [line('nope {1}'), end, { type: 'idle-done' }, line('a NOOP'), end])
  })

  test('authenticate: raw lines, one per push', () => {
    const framer = createFramer(defaultFramerLimits)
    framer.setMode('authenticate')
    assert.deepEqual(normalise(framer.push(enc('dGVzdA== {1}\r\n*\r\n'))), [
      { type: 'auth-line', bytes: 'dGVzdA== {1}' },
    ])
    framer.setMode('command')
    assert.deepEqual(normalise(framer.push(new Uint8Array(0))), [line('*'), end])
  })
})

describe('framer: limits (08 §7)', () => {
  test('line-too-long when the line is complete', () => {
    assert.deepEqual(frame('a 12345678\r\nb NOOP\r\n', { maxLine: 9 }), [
      error('line-too-long', 'a'),
      line('b NOOP'),
      end,
    ])
    assert.deepEqual(frame('a 12345678\nb NOOP\n', { maxLine: 9 }), [error('line-too-long', 'a'), line('b NOOP'), end])
    assert.deepEqual(frame('a 1234567\r\n', { maxLine: 9 }), [line('a 1234567'), end])
    assert.deepEqual(frame('a 12345678\r\n', { maxLine: 10 }), [line('a 12345678'), end])
  })

  test('line-too-long before the end of the line arrives: the rest of the line is skipped', () => {
    const framer = createFramer({ ...defaultFramerLimits, maxLine: 6 })
    const events = drive(framer, [enc('t1 123'), enc('45'), enc('6'), enc('7\r\nb NOOP\r\n')])
    assert.deepEqual(normalise(events), [error('line-too-long', 't1'), line('b NOOP'), end])
    assert.deepEqual(frame('abcdefgh\r\n', { maxLine: 4 }), [error('line-too-long', null)])
  })

  test('line-too-long on a continuation line keeps the tag', () => {
    assert.deepEqual(frame('t X {1}\r\nz 123456789\r\n', { maxLine: 8 }).slice(-1), [error('line-too-long', 't')])
    assert.deepEqual(frame('t X {1}\r\nz 12345678\n', { maxLine: 8 }).slice(-1), [error('line-too-long', 't')])
  })

  test('literal-too-large: sync is never sent, non-sync is swallowed', () => {
    assert.deepEqual(frame('a APPEND m {10}\r\nb NOOP\r\n', { maxLiteral: 9 }), [
      line('a APPEND m {10}'),
      error('literal-too-large', 'a'),
      line('b NOOP'),
      end,
    ])
    assert.deepEqual(frame('a APPEND m {10+}\r\n0123456789\r\nb NOOP\r\n', { maxLiteral: 9 }), [
      line('a APPEND m {10+}'),
      error('literal-too-large', 'a'),
      line('b NOOP'),
      end,
    ])
  })

  test('non-sync-too-large (LITERAL-, RFC 7888 §4)', () => {
    assert.deepEqual(frame('a APPEND m {4097+}\r\n'.concat('x'.repeat(4097), '\r\nb NOOP\r\n')).slice(1), [
      error('non-sync-too-large', 'a'),
      line('b NOOP'),
      end,
    ])
    assert.deepEqual(frame('a APPEND m {4097}\r\n').slice(1), [announced('a', 4097)])
  })

  test('too-many-literals and command-too-large', () => {
    assert.deepEqual(frame('a X {1}\r\n1 {1}\r\n2\r\n', { maxLiteralsPerCommand: 1 }).slice(-3, -2), [
      error('too-many-literals', 'a'),
    ])
    assert.deepEqual(frame('a X {1}\r\n1 {1}\r\n2\r\n', { maxCommandBytes: 12 }).slice(-3, -2), [
      error('command-too-large', 'a'),
    ])
  })

  test('bad-literal: more digits than a size can have', () => {
    assert.deepEqual(frame('a X {1234567890123456}\r\nb NOOP\r\n'), [
      line('a X {1234567890123456}'),
      error('bad-literal', 'a'),
      line('b NOOP'),
      end,
    ])
  })
})

/** Commands with every framing feature: literals of each kind, quotes, refusals and limit hits. */
const piece = fc.oneof(
  fc.constantFrom('a', ' ', '"', '\\', '{', '}', '+', '~', '(', ')', '\r', 'x', 'DONE'),
  fc.nat(12).map((n) => `{${n}}\r\n${'L'.repeat(n)}`),
  fc.nat(12).map((n) => `~{${n}+}\r\n${'\r\n'.repeat(n).slice(0, n)}`),
  fc.constant('\r\n'),
  fc.constant('\n'),
)
const input = fc.array(piece, { maxLength: 40 }).map((p) => enc(p.join('')))
const limits = { ...defaultFramerLimits, maxLine: 24, maxLiteral: 10, maxNonSyncLiteral: 8, streamThreshold: 4 }
const decide: Decide = (e) => e.size % 3 !== 1

describe('framer: chunk-split invariance (08 §8)', () => {
  test('every split point gives the same events', () => {
    fc.assert(
      fc.property(input, (bytes) => {
        const whole = normalise(drive(createFramer(limits), [bytes], decide))
        for (let i = 1; i < bytes.length; i++) {
          assert.deepEqual(normalise(drive(createFramer(limits), split(bytes, [i]), decide)), whole)
        }
      }),
      { numRuns: 300, seed: 20261128 },
    )
  })

  test('random chunking gives the same events', () => {
    fc.assert(
      fc.property(input, fc.array(fc.nat(400)), (bytes, cuts) => {
        const whole = normalise(drive(createFramer(limits), [bytes], decide))
        assert.deepEqual(normalise(drive(createFramer(limits), split(bytes, cuts), decide)), whole)
      }),
      { numRuns: 500, seed: 20261128 },
    )
  })
})
