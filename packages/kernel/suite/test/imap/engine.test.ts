import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { describe, it } from 'node:test'
import type { SessionId } from 'haraka/core'
import type { EngineAction } from 'haraka/wire'
import { createImapEngine, verbOf } from '../../src/imap/engine.ts'
import type { ImapEngineEvent } from '../../src/imap/session.ts'

type Action = EngineAction<ImapEngineEvent>
const enc = (s: string) => Buffer.from(s, 'latin1')
const events = (a: readonly Action[]) => a.flatMap((x) => (x.type === 'event' ? [x.event] : []))
const written = (a: readonly Action[]) =>
  a.flatMap((x) => (x.type === 'write' ? [Buffer.from(x.bytes).toString('latin1')] : [])).join('')
const ok = (tag: string) => ({
  type: 'responses' as const,
  responses: [{ type: 'tagged' as const, tag, status: 'OK' as const, text: 'done' }],
})

describe('imap engine', () => {
  it('names the verb of a partial first line', () => {
    assert.equal(verbOf(enc('a APPEND INBOX {5}')), 'APPEND')
    assert.equal(verbOf(enc('a UID FETCH 1 BODY[]')), 'FETCH')
    assert.equal(verbOf(enc('a')), null)
    assert.equal(verbOf(undefined), null)
    assert.equal(verbOf(enc('a UID')), null)
  })

  it('emits one command at a time and parses the next after the tagged reply', () => {
    const e = createImapEngine({ id: 'S' as SessionId })
    const first = events(e.push(enc('a NOOP\r\nb CAPABILITY\r\n')))
    assert.deepEqual(
      first.map((x) => x.type === 'command' && [x.command.name, x.id]),
      [['NOOP', 'S.1']],
    )
    assert.ok(e.buffered > 0)
    const next = e.submit(ok('a'))
    assert.match(written(next), /^a OK done\r\n$/)
    assert.deepEqual(
      events(next).map((x) => x.type === 'command' && x.command.name),
      ['CAPABILITY'],
    )
    assert.deepEqual(events(e.submit(ok('b'))), [])
  })

  it('arms the pre-auth timer on the greeting and clears it at login', () => {
    const e = createImapEngine({ preAuthMs: 1234 })
    const greet = e.submit({ type: 'responses', responses: [{ type: 'status', status: 'OK', text: 'hi' }] })
    assert.deepEqual(greet[0], { type: 'set-timer', name: 'pre-auth', ms: 1234 })
    assert.deepEqual(e.submit({ type: 'state', state: 'authenticated' }), [{ type: 'clear-timer', name: 'pre-auth' }])
    assert.deepEqual(e.submit({ type: 'state', state: 'selected' }), [])
  })

  it('parses with the state the session set', () => {
    const e = createImapEngine()
    const bad = events(e.push(enc('a SELECT INBOX\r\n')))
    assert.equal(bad[0]?.type, 'parse-error')
    e.submit({ type: 'responses', responses: [{ type: 'tagged', tag: 'a', status: 'BAD', text: 'x' }] })
    e.submit({ type: 'state', state: 'authenticated' })
    assert.equal(events(e.push(enc('b SELECT INBOX\r\n')))[0]?.type, 'command')
  })

  it('asks the session about each literal and writes the continuation for a sync one', () => {
    const e = createImapEngine()
    e.submit({ type: 'state', state: 'authenticated' })
    const ann = events(e.push(enc('a APPEND INBOX {5}\r\n')))
    assert.deepEqual(ann, [
      { type: 'literal-announced', tag: 'a', command: 'APPEND', size: 5, sync: true, binary: false, streamed: false },
    ])
    const go = e.submit({ type: 'accept-literal' })
    assert.equal(written(go), '+ Ready for literal data\r\n')
    const cmd = events(e.push(enc('hello\r\n')))
    assert.equal(cmd[0]?.type === 'command' && cmd[0].command.name, 'APPEND')
    assert.throws(() => e.submit({ type: 'accept-literal' }), /no literal/)
  })

  it('refuses a literal with the session reply and reads on', () => {
    const e = createImapEngine()
    e.submit({ type: 'state', state: 'authenticated' })
    events(e.push(enc('a APPEND INBOX {5}\r\n')))
    const r = e.submit({
      type: 'reject-literal',
      response: { type: 'tagged', tag: 'a', status: 'NO', code: { code: 'TOOBIG' }, text: 'big' },
    })
    assert.equal(written(r), 'a NO [TOOBIG] big\r\n')
    assert.equal(events(e.push(enc('b NOOP\r\n')))[0]?.type, 'command')
  })

  it('streams a big literal in acknowledged chunks before the command', () => {
    const e = createImapEngine({ framer: { streamThreshold: 4 } })
    e.submit({ type: 'state', state: 'authenticated' })
    const ann = events(e.push(enc('a APPEND INBOX {10+}\r\n')))
    assert.equal(ann[0]?.type === 'literal-announced' && ann[0].streamed, true)
    assert.equal(written(e.submit({ type: 'accept-literal' })), '')
    assert.deepEqual(events(e.push(enc('abc'))), [{ type: 'literal-chunk', bytes: enc('abc'), final: false }])
    assert.deepEqual(events(e.push(enc('def'))), [])
    const rest = events(e.submit({ type: 'literal-ack' }))
    assert.deepEqual(rest, [{ type: 'literal-chunk', bytes: enc('def'), final: false }])
    const last = events(e.push(enc('ghij\r\n')))
    assert.deepEqual(last, [])
    const fin = events(e.submit({ type: 'literal-ack' }))
    assert.equal(fin[0]?.type, 'literal-chunk')
    assert.equal(fin[0]?.type === 'literal-chunk' && fin[0].final, true)
    const c = fin[1]
    assert.ok(c?.type === 'command' && c.command.name === 'APPEND')
    if (c?.type === 'command' && c.command.name === 'APPEND') {
      const lit = c.command.messages[0]?.data
      assert.ok(lit?.type === 'literal' && lit.literal.kind === 'streamed' && lit.literal.size === 10)
    }
    assert.deepEqual(e.submit({ type: 'literal-ack' }), [])
  })

  it('holds reading after a tagged OK to STARTTLS and drops the plaintext it holds', () => {
    const e = createImapEngine()
    e.push(enc('a STARTTLS\r\nb NOOP\r\n'))
    assert.deepEqual(events(e.submit(ok('a'))), [])
    const tls = e.submit({ type: 'starttls' })
    assert.deepEqual(tls, [{ type: 'starttls' }])
    assert.equal(e.buffered, 0)
    assert.deepEqual(events(e.push(enc('c NOOP\r\n'))).length, 1)
    const info = e.transport({ type: 'tls-established', tls: { version: 'TLSv1.3' } as never })
    assert.equal(events(info)[0]?.type, 'tls')
  })

  it('resumes after a refused STARTTLS and holds after COMPRESS until the swap', () => {
    const e = createImapEngine()
    e.push(enc('a STARTTLS\r\n'))
    e.submit({ type: 'responses', responses: [{ type: 'tagged', tag: 'a', status: 'BAD', text: 'no' }] })
    e.submit({ type: 'state', state: 'authenticated' })
    // the client compressed what it sent behind COMPRESS: those bytes go to the inflater, not the framer
    const behind = zlib.deflateRawSync('c NOOP\r\n', { finishFlush: zlib.constants.Z_SYNC_FLUSH })
    events(e.push(Buffer.concat([enc('b COMPRESS DEFLATE\r\n'), behind.subarray(0, 3)])))
    e.push(behind.subarray(3))
    assert.deepEqual(events(e.submit(ok('b'))), [])
    const swap = e.submit({ type: 'compress' })
    assert.deepEqual(swap, [{ type: 'compress', algorithm: 'deflate', pending: behind }])
    assert.equal(e.buffered, 0)
    assert.deepEqual(events(e.push(enc('d NOOP\r\n')))[0]?.type, 'command')
  })

  it('closes on logout, autologout and eof; writes nothing after', () => {
    const e = createImapEngine()
    assert.deepEqual(e.submit({ type: 'logout' }).at(-1), { type: 'close' })
    assert.deepEqual(e.submit(ok('x')), [])
    assert.deepEqual(e.push(enc('a NOOP\r\n')), [])
    assert.deepEqual(e.transport({ type: 'eof' }), [])
    const t = createImapEngine()
    assert.deepEqual(t.transport({ type: 'timer', name: 'other' }), [])
    assert.deepEqual(t.transport({ type: 'drained' }), [])
    const idle = t.transport({ type: 'timer', name: 'idle' })
    assert.match(written(idle), /^\* BYE Autologout/)
    const f = createImapEngine()
    assert.deepEqual(events(f.transport({ type: 'eof', error: new Error('reset') })), [
      { type: 'closed', error: new Error('reset') },
    ])
    const g = createImapEngine()
    assert.deepEqual(events(g.transport({ type: 'eof' })), [{ type: 'closed' }])
    const h = createImapEngine()
    assert.deepEqual(h.transport({ type: 'tls-failed', error: new Error('x') }), [{ type: 'close' }])
  })

  it('reports framer limits and idle and authenticate lines', () => {
    const e = createImapEngine({ framer: { maxLine: 10 } })
    const lim = events(e.push(enc('a NOOP xxxxxxxxxxxxxxxxx\r\n')))
    assert.deepEqual(lim, [{ type: 'limit', error: 'line-too-long', tag: 'a' }])
    e.submit({ type: 'responses', responses: [{ type: 'status', status: 'BAD', text: 'long' }] })
    e.submit({ type: 'state', state: 'authenticated' })
    events(e.push(enc('b IDLE\r\n')))
    e.submit({ type: 'mode', mode: 'idle' })
    e.submit({ type: 'responses', responses: [{ type: 'continue', text: 'idling' }] })
    assert.deepEqual(events(e.push(enc('DONE\r\n'))), [{ type: 'idle-done' }])
    e.submit(ok('b'))
    const a = createImapEngine()
    events(a.push(enc('c AUTHENTICATE PLAIN\r\n')))
    a.submit({ type: 'mode', mode: 'authenticate' })
    a.submit({ type: 'responses', responses: [{ type: 'continue', text: '' }] })
    assert.deepEqual(events(a.push(enc('AGFAYg==\r\n'))), [{ type: 'auth-line', response: 'AGFAYg==' }])
  })

  it('encodes streams as write-stream and applies ENABLE to parser and encoder', () => {
    const e = createImapEngine()
    e.submit({ type: 'state', state: 'selected' })
    e.submit({ type: 'enable', utf8Accept: true, uidOnly: true, rev2: true, enabled: ['UIDONLY'] })
    const r = events(e.push(enc('a FETCH 1 FLAGS\r\n')))
    assert.equal(r[0]?.type === 'parse-error' && r[0].error.code?.code, 'UIDREQUIRED')
    const stream = new ReadableStream<Uint8Array>({ start: (c) => c.close() })
    const out = e.submit({
      type: 'responses',
      responses: [
        { type: 'LIST', data: { attributes: [], delimiter: '/', mailbox: 'Ä' } },
        {
          type: 'FETCH',
          seq: 1,
          items: [{ item: 'BODY[]', section: { part: [] }, origin: null, size: 0, data: stream }],
        },
        { type: 'tagged', tag: 'a', status: 'BAD', text: 'x' },
      ],
    })
    assert.deepEqual(
      out.map((x) => x.type),
      ['write', 'write-stream', 'write'],
    )
    assert.match(written(out), /"\xc3\x84"/)
    e.submit({ type: 'enable' })
  })
})
