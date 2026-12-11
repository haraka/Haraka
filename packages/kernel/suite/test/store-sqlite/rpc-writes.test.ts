import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { decode, encode, LineReader } from '../../src/store-sqlite/codec.ts'
import { lineWriter } from '../../src/store-sqlite/rpc.ts'

describe('store RPC writes', () => {
  it('sends the lines of one loop turn as one write, in order', async () => {
    const writes: string[] = []
    const write = lineWriter({ write: (s: string) => writes.push(s) > 0 })
    write('a\n')
    write('b\n')
    await Promise.resolve()
    write('c\n')
    assert.deepEqual(writes, [])
    await new Promise((resolve) => setImmediate(resolve))
    write('d\n')
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(writes, ['a\nb\nc\n', 'd\n'])
  })

  it('splits streamed chunks into newline-terminated lines', () => {
    const reader = new LineReader()
    const lines: string[] = []
    reader.push('hel', (l) => lines.push(l))
    reader.push('lo\nwor', (l) => lines.push(l))
    reader.push('ld\n', (l) => lines.push(l))
    assert.deepEqual(lines, ['hello', 'world'])
  })

  it('round-trips primitives, nested tagged values, and untagged objects', () => {
    assert.equal(decode(encode(null)), null)
    assert.equal(decode(encode(42)), 42)
    assert.equal(decode(encode('hi')), 'hi')
    assert.deepEqual(decode(encode({ a: 1, b: [2, 3], d: new Date('2026-12-03T00:00:00.000Z') })), {
      a: 1,
      b: [2, 3],
      d: '2026-12-03T00:00:00.000Z',
    })
    assert.deepEqual(decode(encode({ m: 9n, u8: new Uint8Array([1, 2]), u32: new Uint32Array([7, 8]) })), {
      m: 9n,
      u8: new Uint8Array([1, 2]),
      u32: new Uint32Array([7, 8]),
    })
  })
})
