import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import { setImmediate as tick } from 'node:timers/promises'
import {
  LogCapture,
  assertLineIds,
  assertLogIds,
  checkLogIds,
  defaultMarkChannels,
  formatViolations,
  marksFromChannels,
  parseIdSlot,
  parseLogLine,
  recordSource,
  stdioSource,
  writerSource,
  type LogIds,
} from '../../tools/log-ids/index.ts'

type Format = 'text' | 'json' | 'logfmt'

/** a stand-in for the v4 logger: formats a line with the IDs it was bound to */
function toyLogger(format: Format, write: (s: string) => void) {
  const line = (level: string, slot: { ids?: LogIds; scope?: string }, msg: string) => {
    const txn = slot.ids?.txn === undefined ? undefined : `${slot.ids.conn}.${slot.ids.txn}`
    if (format === 'json') {
      write(`${JSON.stringify({ level, conn_id: slot.ids?.conn, txn_id: txn, scope: slot.scope, msg })}\n`)
    } else if (format === 'logfmt') {
      const ids = slot.ids ? `conn_id=${slot.ids.conn}${txn ? ` txn_id=${txn}` : ''}` : `scope=${slot.scope}`
      write(`level=${level} ${ids} msg=${JSON.stringify(msg)}\n`)
    } else {
      const id = slot.scope ?? txn ?? slot.ids?.conn ?? '-'
      write(`[${level.toUpperCase()}] [${id}] [core] ${msg}\n`)
    }
  }
  return {
    scoped: (scope: string, msg: string) => line('info', { scope }, msg),
    bound: (ids: LogIds, msg: string) => line('info', { ids }, msg),
  }
}

/** concurrent sessions, each with two transactions, interleaved across event-loop turns */
async function runSessions(capture: LogCapture, log: ReturnType<typeof toyLogger>, conns: string[]) {
  log.scoped('boot', 'listening')
  await Promise.all(
    conns.map(async (conn) => {
      capture.sessionStart(conn)
      log.bound({ conn }, 'connect')
      for (const txn of [1, 2]) {
        capture.txnStart(conn, txn)
        await tick()
        log.bound({ conn, txn }, `mail from, txn ${txn}`)
        await tick()
        log.bound({ conn, txn }, 'queued')
        capture.txnEnd(conn, txn)
      }
      log.bound({ conn }, 'disconnect')
      capture.sessionEnd(conn)
    }),
  )
  log.scoped('worker:3', 'drained')
}

const conns = ['4C1A1F4B-AAAA', '9D2E0C11-BBBB', '0F00BA11-CCCC']

describe('log-ID harness', () => {
  for (const format of ['text', 'json', 'logfmt'] as const) {
    it(`passes a correct ${format} run with interleaved sessions`, async () => {
      const source = writerSource()
      const capture = new LogCapture([source])
      await runSessions(capture, toyLogger(format, source.write), conns)
      capture.stop()
      assert.equal(capture.lines.length, 2 + conns.length * 6)
      assertLogIds(capture)
      assertLineIds(
        capture,
        new RegExp(format === 'text' ? `${conns[1]}\\.2\\] \\[core\\] queued` : `${conns[1]}.2.*queued`),
        {
          conn: conns[1] as string,
          txn: 2,
        },
      )
    })
  }

  it('catches each way a line can lose its ID', async () => {
    const source = writerSource()
    const capture = new LogCapture([source, stdioSource()])
    const log = toyLogger('text', source.write)
    const [a, b] = conns as [string, string]
    capture.sessionStart(a)
    capture.txnStart(a, 1)
    source.write('[INFO] [-] [plugin] logged without the connection\n')
    console.log('console.log from a plugin')
    source.write(`[ERROR] [${a}.1] [core] Error: boom\n    at hook (plugin.js:1:1)\n`)
    capture.txnEnd(a, 1)
    capture.txnStart(a, 2)
    log.bound({ conn: a, txn: 1 }, 'still bound to the old transaction')
    log.bound({ conn: b }, 'a connection this run never opened')
    log.bound({ conn: a, txn: 7 }, 'a transaction that never started')
    source.write('[INFO] [] [core] empty marker\n')
    source.write('[INFO] [imap] [core] a scope not on the list\n')
    source.write(`{"level":"info","queue_id":"${a}.1.1","conn_id":"${a}","msg":"outbound"}\n`)
    source.write('\n')
    capture.sessionEnd(a)
    capture.stop()
    const reasons = checkLogIds(capture.timeline).map((v) => [v.source, v.reason])
    assert.deepEqual(reasons, [
      ['logger', 'no connection/transaction ID and no scope marker'],
      ['stdio', 'not in a log format: a console.* call or a write that bypassed the logger?'],
      ['logger', 'not in a log format: a console.* call or a write that bypassed the logger?'],
      ['logger', `stale transaction ${a}.1 while ${a}.2 is open`],
      ['logger', `connection ${b} is not a session of this run`],
      ['logger', `transaction ${a}.7 never started`],
      ['logger', 'no connection/transaction ID and no scope marker'],
      ['logger', 'connection imap is not a session of this run'],
      ['logger', `delivery ${a}.1.1 never started`],
    ])
    assert.throws(() => assertLogIds(capture), /9 log lines without the right ID/)
    assert.deepEqual(checkLogIds(capture.timeline, { scopes: /^(boot|imap)$/, staleTransactions: 'allow' }).length, 7)
  })

  it('accepts outbound lines of a started delivery', () => {
    const capture = new LogCapture([])
    capture.deliveryStart('4C1A.1.1')
    capture.timeline.push({ kind: 'line', source: 's', line: '[INFO] [4C1A.1.1] [outbound] delivered' })
    capture.deliveryEnd('4C1A.1.1')
    capture.timeline.push({
      kind: 'line',
      source: 's',
      line: '{"level":"info","conn_id":"4C1A","queue_id":"4C1A.1.1"}',
    })
    assert.deepEqual(checkLogIds(capture.timeline), [])
  })

  it('refuses marks for a session it never saw start', () => {
    const capture = new LogCapture([])
    capture.txnStart('nope', 1)
    assert.throws(() => checkLogIds(capture.timeline), /txn-start for nope before its session-start/)
  })

  it('names the line when an ID is not the expected one', () => {
    const source = writerSource()
    const capture = new LogCapture([source])
    source.write('[INFO] [A.1] [core] hello\n[INFO] [boot] [core] up\n')
    assert.throws(() => assertLineIds(capture, /hello/, { conn: 'A', txn: 2 }), /expected .* on: \[INFO\] \[A\.1\]/)
    assert.throws(() => assertLineIds(capture, /up/, { conn: 'A' }), /expected/)
    assert.throws(() => assertLineIds(capture, /absent/, { conn: 'A' }), /no log line matches/)
  })

  it('shortens long reports', () => {
    const v = Array.from({ length: 25 }, (_, i) => ({ index: i, source: 's', line: 'x', reason: 'r' }))
    assert.match(formatViolations(v), /and 5 more$/)
  })
})

describe('log line parser', () => {
  it('reads the v3 text format, with or without a timestamp and origin', () => {
    assert.deepEqual(parseLogLine('2026-11-28T10:00:00.000Z [NOTICE] [ABC.3] [core] hi'), {
      raw: '2026-11-28T10:00:00.000Z [NOTICE] [ABC.3] [core] hi',
      format: 'text',
      level: 'NOTICE',
      ids: { conn: 'ABC', txn: 3 },
    })
    assert.equal(parseLogLine('[INFO] [boot] hi').scope, 'boot')
    assert.equal(parseLogLine('[INFO] [-] [core] hi').ids, undefined)
  })

  it('reads ID slots', () => {
    assert.deepEqual(parseIdSlot('A'), { conn: 'A' })
    assert.deepEqual(parseIdSlot('A.2.1'), { conn: 'A', txn: 2, queue: 'A.2.1' })
    assert.equal(parseIdSlot(''), undefined)
    assert.equal(parseIdSlot('.1'), undefined)
  })

  it('reads JSON fields, with txn_id as a number or as <conn>.<n>', () => {
    assert.deepEqual(parseLogLine('{"level":"warn","conn_id":"A","txn_id":2,"trace_id":"t"}').ids, {
      conn: 'A',
      txn: 2,
    })
    assert.deepEqual(parseLogLine('{"conn_id":"A","txn_id":"A.4"}').ids, { conn: 'A', txn: 4 })
    assert.equal(parseLogLine('{"scope":"config"}').scope, 'config')
    assert.equal(parseLogLine('{"scope":"bogus"}').scope, undefined)
    assert.equal(parseLogLine('{not json').format, 'unparsed')
  })

  it('reads logfmt, quoted values included', () => {
    const p = parseLogLine('level=error conn_id=A txn_id=A.1 msg="a \\"quoted\\" message" empty=')
    assert.deepEqual([p.format, p.level, p.ids], ['logfmt', 'ERROR', { conn: 'A', txn: 1 }])
    assert.equal(parseLogLine('plain words').format, 'unparsed')
  })
})

describe('sources', () => {
  it('takes LogRecord objects through a LogSink-shaped sink', () => {
    const source = recordSource()
    const capture = new LogCapture([source])
    capture.sessionStart('A')
    capture.txnStart('A', 1)
    source.sink.write({ time: 1, level: 'info', msg: 'rcpt ok', txn_id: 'A.1', origin: 'rcpt' })
    source.sink.write({ time: 2, level: 'info', msg: 'reloaded', scope: 'store:2' })
    source.sink.write({ time: 3, level: 'info', msg: 'sent', queue_id: 'B.1.1' })
    capture.stop()
    assert.equal(source.sink.format, 'json')
    assert.deepEqual(
      checkLogIds(capture.timeline).map((v) => v.reason),
      ['delivery B.1.1 never started'],
    )
    assertLineIds(capture, /rcpt ok/, { conn: 'A', txn: 1 })
  })

  it('joins chunks split mid-line and keeps a trailing partial line on stop', () => {
    const source = writerSource('w')
    const capture = new LogCapture([source])
    source.write('[INFO] [bo')
    source.write('ot] [core] one\r\n[INFO] [boot] two')
    capture.stop()
    source.write('after stop is ignored\n')
    assert.deepEqual(capture.lines, ['[INFO] [boot] [core] one', '[INFO] [boot] two'])
  })

  it('captures stdout and stderr writes, calls their callbacks and restores the streams', () => {
    const before = process.stdout.write
    const capture = new LogCapture([stdioSource()])
    let called = false
    process.stderr.write(Buffer.from('bytes on stderr\n'), () => {
      called = true
    })
    process.stdout.write('text on stdout\n')
    capture.stop()
    assert.equal(process.stdout.write, before)
    assert.equal(called, true)
    assert.deepEqual(capture.lines, ['bytes on stderr', 'text on stdout'])
  })

  it('takes session marks from diagnostics_channel', () => {
    const capture = new LogCapture([])
    const off = marksFromChannels(capture)
    const ch = defaultMarkChannels
    diagnostics_channel.channel(ch.sessionStart).publish({ conn: 'A' })
    diagnostics_channel.channel(ch.txnStart).publish({ conn: 'A', txn: 1 })
    diagnostics_channel.channel(ch.txnEnd).publish({ conn: 'A', txn: 1 })
    diagnostics_channel.channel(ch.deliveryStart).publish({ queue: 'A.1.1' })
    diagnostics_channel.channel(ch.deliveryEnd).publish({ queue: 'A.1.1' })
    diagnostics_channel.channel(ch.sessionEnd).publish({ conn: 'A' })
    off()
    diagnostics_channel.channel(ch.sessionStart).publish({ conn: 'B' })
    assert.deepEqual(
      capture.timeline.map((e) => (e.kind === 'mark' ? e.mark.type : e.line)),
      ['session-start', 'txn-start', 'txn-end', 'delivery-start', 'delivery-end', 'session-end'],
    )
  })
})
