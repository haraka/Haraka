import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SseParser } from '../../src/webmail/jmap/sse.ts'

test('events across chunks, CRLF and CR line ends, comments and fields', () => {
  const p = new SseParser()
  assert.deepEqual(p.push(': hello\r\nevent: state\r\ndata: {"a"'), [])
  assert.deepEqual(p.push(':1}\r'), [])
  assert.deepEqual(p.push('\n\r\n'), [{ event: 'state', data: '{"a":1}', id: undefined, retry: undefined }])
  assert.deepEqual(p.push('id: 7\nretry: 1500\ndata\ndata: two\n\n'), [
    { event: 'message', data: '\ntwo', id: '7', retry: 1500 },
  ])
  assert.deepEqual(p.push('retry: soon\nid: a\0b\nunknown: x\ndata:x\r\r'), [
    { event: 'message', data: 'x', id: '7', retry: 1500 },
  ])
  assert.deepEqual(p.push('event: ping\n\n'), [])
  assert.deepEqual(p.push('data: a\r'), [])
  assert.deepEqual(p.push('\r'), [{ event: 'message', data: 'a', id: '7', retry: 1500 }])
})
