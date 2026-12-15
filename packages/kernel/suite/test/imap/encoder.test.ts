import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createEncoder, defaultEncoderOptions, imapDateTime } from '../../src/imap/encoder/index.ts'
import type { EncoderOptions, Response, ThreadResponseNode } from '../../src/imap/responses.ts'

const encoder = createEncoder()
const text = (r: Response, opts: Partial<EncoderOptions> = {}) =>
  Buffer.concat(encoder.encode(r, { ...defaultEncoderOptions, ...opts }) as Uint8Array[]).toString('latin1')

describe('encoder', () => {
  test('resp-text is one line, and ASCII until UTF-8 is enabled', () => {
    assert.equal(text({ type: 'tagged', tag: 'a', status: 'OK', text: 'x\r\ny\0zé' }), 'a OK x  y z?\r\n')
    assert.equal(text({ type: 'tagged', tag: 'a', status: 'OK', text: 'é' }, { utf8: true }), 'a OK \xc3\xa9\r\n')
    assert.equal(
      text({ type: 'tagged', tag: 'a', status: 'OK', code: { code: 'ALERT' }, text: '' }),
      'a OK [ALERT]\r\n',
    )
  })

  test('strings: quoted, literal past maxQuoted or with CR/LF/8-bit, never a bare NIL atom', () => {
    const id = (v: string) => text({ type: 'ID', params: new Map([['k', v]]) }, { maxQuoted: 4 })
    assert.equal(id('a"b'), '* ID ("k" "a\\"b")\r\n')
    assert.equal(id('abcde'), '* ID ("k" {5}\r\nabcde)\r\n')
    assert.equal(id('a\nb'), '* ID ("k" {3}\r\na\nb)\r\n')
    assert.equal(id('é'), '* ID ("k" {2}\r\n\xc3\xa9)\r\n')
    assert.equal(text({ type: 'ID', params: new Map([['k', 'é']]) }, { utf8: true }), '* ID ("k" "\xc3\xa9")\r\n')
    assert.equal(text({ type: 'MYRIGHTS', mailbox: 'NIL', rights: 'lr' }), '* MYRIGHTS "NIL" lr\r\n')
    assert.equal(text({ type: 'MYRIGHTS', mailbox: 'a b', rights: '' }), '* MYRIGHTS "a b" ""\r\n')
  })

  test('mailbox names in modified UTF-7, or UTF-8 when enabled', () => {
    const list = (utf8: boolean) =>
      text({ type: 'LIST', data: { attributes: [], delimiter: '/', mailbox: '台北', childInfo: [] } }, { utf8 })
    assert.equal(list(false), '* LIST () "/" &U,BTFw-\r\n')
    assert.equal(list(true), '* LIST () "/" "\xe5\x8f\xb0\xe5\x8c\x97"\r\n')
  })

  test('body sections stream in place with their announced size', () => {
    const stream = new ReadableStream<Uint8Array>()
    const out = encoder.encode(
      {
        type: 'FETCH',
        seq: 1,
        items: [
          { item: 'UID', uid: 7 },
          { item: 'BINARY[]', section: { part: [1] }, origin: null, size: 9, data: stream },
          { item: 'BODY[]', section: { part: [] }, origin: 0, size: 3, data: Buffer.from('a\0b') },
        ],
      },
      defaultEncoderOptions,
    )
    assert.equal(out.length, 3)
    assert.equal(Buffer.from(out[0] as Uint8Array).toString(), '* 1 FETCH (UID 7 BINARY[1] ~{9}\r\n')
    assert.equal(out[1], stream)
    assert.equal(Buffer.from(out[2] as Uint8Array).toString(), ' BODY[]<0> {3}\r\na\0b)\r\n')
    const url = encoder.encode(
      { type: 'URLFETCH', results: [{ url: 'u', data: stream, size: 3 }] },
      defaultEncoderOptions,
    )
    assert.equal(Buffer.from(url[0] as Uint8Array).toString(), '* URLFETCH "u" {3}\r\n')
    assert.equal(url[1], stream)
  })

  test('THREAD of a 10,000-deep reply chain, without recursion', () => {
    let node: ThreadResponseNode = { uid: 10_000, children: [] }
    for (let uid = 9_999; uid >= 1; uid--) node = { uid, children: [node] }
    const nested: ThreadResponseNode = { uid: null, children: [{ uid: 1, children: [] }, node] }
    const out = text({ type: 'THREAD', threads: [nested] })
    assert.ok(out.startsWith('* THREAD ((1)(1 2 3 '))
    assert.ok(out.endsWith(' 9999 10000))\r\n'))
  })

  test('response codes with optional parts', () => {
    assert.equal(
      text({ type: 'status', status: 'OK', code: { code: 'INPROGRESS', tag: 'a', done: null, total: 5 }, text: 'x' }),
      '* OK [INPROGRESS ("a" NIL 5)] x\r\n',
    )
    assert.equal(
      text({ type: 'status', status: 'NO', code: { code: 'BADCHARSET', charsets: [] }, text: 'x' }),
      '* NO [BADCHARSET] x\r\n',
    )
  })

  test('METADATA values: string, literal8 with NUL, NIL', () => {
    const entries = [
      { name: '/a', value: Buffer.from('v') },
      { name: '/b', value: Buffer.from('\0') },
      { name: '/c', value: null },
    ]
    assert.equal(text({ type: 'METADATA', mailbox: 'x', entries }), '* METADATA x (/a "v" /b ~{1}\r\n\0 /c NIL)\r\n')
  })

  test('date-time is UTC with a space-padded day', () => {
    assert.equal(imapDateTime(Date.UTC(1996, 6, 7, 2, 44, 25)), '" 7-Jul-1996 02:44:25 +0000"')
  })
})
