import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fc from 'fast-check'
import { AUTH_LINE_MAX } from '../src/index.ts'
import type { SmtpServerEvent, SmtpServerInput, SmtpServerOptions } from '../src/index.ts'
import { acceptAll, Harness, r, type Responder } from './support.ts'

/** Client units: each is one command, one message body, or junk; together they cover every engine mode. */
const line = fc.stringMatching(/^[ -~]{0,40}$/)
const bodyLine = fc.oneof(
  line,
  line.map((l) => `.${l}`),
  fc.constant('.'),
  fc.constant('..'),
  fc.stringMatching(/^[a-z]{990,1010}$/),
)
const bodyEnd = fc.constantFrom('\r\n', '\n', '\r', '\r\n', '\r\n')
const body = fc
  .array(fc.tuple(bodyLine, bodyEnd), { maxLength: 8 })
  .map((ls) => `${ls.map(([l, e]) => l + e).join('')}.\r\n`)

const unit = fc.oneof(
  fc.constantFrom(
    'EHLO client.test\r\n',
    'HELO client.test\r\n',
    'MAIL FROM:<a@b.test>\r\n',
    'MAIL FROM:<a@b.test> SIZE=100 BODY=8BITMIME\r\n',
    'RCPT TO:<c@d.test>\r\n',
    'RCPT TO:<c@d.test> NOTIFY=NEVER\r\n',
    'DATA\r\n',
    'RSET\r\n',
    'NOOP\r\n',
    'VRFY x\r\n',
    'AUTH PLAIN\r\n',
    'AGFAYg==\r\n',
    'XCLIENT ADDR=1.2.3.4\r\n',
    'QUIT\r\n',
    'BDAT 0 LAST\r\n',
    'MAIL FROM:<a@b\r\n',
    'NOOP\n',
  ),
  body,
  fc.tuple(fc.nat({ max: 20 }), fc.boolean()).map(([n, last]) => `BDAT ${n}${last ? ' LAST' : ''}\r\n${'x'.repeat(n)}`),
  line.map((l) => `${l}\r\n`),
)

const script = fc.array(unit, { minLength: 1, maxLength: 25 })

/** Splits `bytes` at the given cut points. */
function split(bytes: Buffer, cuts: number[]): Buffer[] {
  const points = [...new Set(cuts.map((c) => c % (bytes.length + 1)))].sort((a, b) => a - b)
  const parts: Buffer[] = []
  let start = 0
  for (const p of points) {
    parts.push(bytes.subarray(start, p))
    start = p
  }
  parts.push(bytes.subarray(start))
  return parts.filter((p) => p.length > 0)
}

/** Events with adjacent data events merged and the timing-dependent pipelined flag kept. */
function normalise(events: readonly SmtpServerEvent[]): unknown[] {
  const out: unknown[] = []
  let data: Buffer[] = []
  const flush = () => {
    if (data.length) out.push({ type: 'data', bytes: Buffer.concat(data).toString('latin1') })
    data = []
  }
  for (const e of events) {
    if (e.type === 'data') {
      data.push(Buffer.from(e.bytes))
      if (!e.last) continue
      flush()
      out.push({ type: 'end' })
      continue
    }
    flush()
    out.push(e)
  }
  flush()
  return out
}

/** All bytes pushed first, replies afterwards: the same bytes split anywhere must give identical events and writes. */
function runDeferred(chunks: Buffer[], opts: Partial<SmtpServerOptions>) {
  const queue: SmtpServerInput[] = []
  const h = new Harness(opts, (ev, harness) => {
    const input = acceptAll(ev, harness)
    if (input) queue.push(input)
    return null
  })
  h.push(...chunks)
  while (queue.length && !h.closed) h.submit(queue.shift() as SmtpServerInput)
  return { events: normalise(h.events), out: h.out }
}

/** Each unit is pushed (split) before replies to it arrive; replies are immediate. */
function runImmediate(units: Buffer[][], opts: Partial<SmtpServerOptions>) {
  const h = new Harness(opts)
  for (const parts of units) h.push(...parts)
  const events = normalise(h.events)
    .filter(
      (e) => (e as SmtpServerEvent).type !== 'protocol-error' || (e as { error: string }).error !== 'early-talker',
    )
    .map((e) => (e && typeof e === 'object' && 'pipelined' in e ? { ...e, pipelined: false } : e))
  return { events, out: h.out }
}

const modes: Partial<SmtpServerOptions>[] = [
  {},
  { bareLineEndings: 'normalise' },
  { maxDataLine: 50, maxMessageBytes: 200 },
]

describe('chunk-split invariance (00 §3.2.1)', () => {
  it('gives the same events and writes for the same bytes split anywhere (replies after all input)', () => {
    fc.assert(
      fc.property(script, fc.array(fc.nat(), { maxLength: 12 }), fc.constantFrom(...modes), (units, cuts, opts) => {
        const bytes = Buffer.from(units.join(''), 'latin1')
        assert.deepEqual(runDeferred(split(bytes, cuts), opts), runDeferred([bytes], opts))
      }),
      { numRuns: Number(process.env.SMTP_SPLIT_RUNS ?? 400) },
    )
  })

  it('gives the same events and writes when each unit is split anywhere (immediate replies)', () => {
    fc.assert(
      fc.property(
        script,
        fc.array(fc.array(fc.nat(), { maxLength: 6 }), { minLength: 25, maxLength: 25 }),
        fc.constantFrom(...modes),
        (units, cuts, opts) => {
          // bytes after an end-of-DATA in the same read are refused, after the reply they run: timing, not splitting
          fc.pre(units.every((u) => !u.slice(0, -3).includes('\r\n.\r\n') && (!u.startsWith('.\r\n') || u === '.\r\n')))
          const whole = units.map((u) => [Buffer.from(u, 'latin1')])
          const parts = units.map((u, i) => split(Buffer.from(u, 'latin1'), cuts[i] as number[]))
          assert.deepEqual(runImmediate(parts, opts), runImmediate(whole, opts))
        },
      ),
      { numRuns: Number(process.env.SMTP_SPLIT_RUNS ?? 400) },
    )
  })

  it('splits a long body at every single position', () => {
    const msg = Buffer.from('a\r\n..b\r\n.c\r\n\r\nd.\r\n.\r\n', 'latin1')
    const whole = runImmediate([[Buffer.from('EHLO x\r\nMAIL FROM:<a@b>\r\nRCPT TO:<c@d>\r\nDATA\r\n')], [msg]], {})
    for (let i = 1; i < msg.length; i++) {
      const parts = [msg.subarray(0, i), msg.subarray(i)]
      const got = runImmediate([[Buffer.from('EHLO x\r\nMAIL FROM:<a@b>\r\nRCPT TO:<c@d>\r\nDATA\r\n')], parts], {})
      assert.deepEqual(got, whole, `split at ${i}`)
    }
  })
})

/** A session that answers every event with a random but valid input. */
function randomResponder(seed: number): Responder {
  let s = seed >>> 0 || 1
  const rand = (n: number) => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return (s >>> 0) % n
  }
  return (ev, h) => {
    if (ev.type === 'data' && ev.last) {
      if (h.lmtp)
        return { type: 'lmtp-replies', replies: h.rcpts.map(() => r([250, 452, 550][rand(3)] as number, 'x')) }
      return { type: 'reply', reply: r([250, 451, 554, 421][rand(4)] as number, 'done') }
    }
    if (ev.type === 'auth-response') return { type: 'reply', reply: r([235, 334, 535][rand(3)] as number, '') }
    if (ev.type !== 'command') return null
    if (ev.command.verb === 'BDAT' && ev.command.last && rand(2) === 0) return null
    const input = acceptAll(ev, h)
    if (input?.type !== 'reply') return input
    if (ev.command.verb === 'RCPT' && rand(3) === 0) {
      h.rcpts.pop()
      return { type: 'reply', reply: r(550, 'no') }
    }
    if (rand(6) === 0 && ev.command.verb !== 'RCPT') return { type: 'reply', reply: r(rand(2) ? 451 : 550, 'refused') }
    return input
  }
}

describe('parser fuzzing (06 M15)', () => {
  const garbage = fc.oneof(
    fc.uint8Array({ maxLength: 300 }).map((a) => Buffer.from(a)),
    fc.array(unit, { maxLength: 20 }).map((u) => Buffer.from(u.join(''), 'latin1')),
    fc
      .array(fc.oneof(unit, fc.constantFrom('\r', '\n', '.', '\r\n.\r\n', '\x16\x03\x01', 'ü', '\xff')), {
        maxLength: 30,
      })
      .map((u) => Buffer.from(u.join(''), 'utf8')),
  )

  it('never throws, always returns, and keeps memory bounded', () => {
    const a = 'a'.repeat(990)
    // CI seed 1661560086: three errors close the session with the rest of the chunk still buffered
    const closedWithBacklog = ['', '.', '.', a, a, '.', a, a, '.', a, a, '.', a, a, a, a, a, '.', a, a, '.', '']
    fc.assert(
      fc.property(
        garbage,
        fc.array(fc.nat(), { maxLength: 10 }),
        fc.integer(),
        fc.constantFrom<Partial<SmtpServerOptions>>(
          {},
          { mode: 'lmtp' },
          { bareLineEndings: 'normalise' },
          { maxErrors: 3 },
        ),
        (bytes, cuts, seed, opts) => {
          const h = new Harness(opts, randomResponder(seed))
          for (const part of split(bytes, cuts)) {
            h.push(part)
            assert.ok(h.engine.buffered <= AUTH_LINE_MAX, `buffered ${h.engine.buffered}`)
          }
          if (seed % 5 === 0) h.transport({ type: 'timer', name: 'idle' })
          h.transport({ type: 'eof' })
          assert.ok(h.events.filter((e) => e.type === 'closed').length <= 1)
        },
      ),
      {
        numRuns: Number(process.env.SMTP_FUZZ_RUNS ?? 2000),
        examples: [[Buffer.from(closedWithBacklog.join('\r\n')), [], 0, { maxErrors: 3 }]],
      },
    )
  })
})
