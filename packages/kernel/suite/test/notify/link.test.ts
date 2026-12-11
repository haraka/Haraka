import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type net from 'node:net'
import { createOutbox, lineSplitter } from '../../src/notify/link.ts'

describe('link helpers', () => {
  it('splits lines across chunks and multi-byte characters, and refuses an unbounded line', () => {
    const lines: string[] = []
    const split = lineSplitter((l) => lines.push(l), 16)
    const bytes = Buffer.from('ä1\n\nb', 'utf8')
    split(bytes.subarray(0, 1))
    split(bytes.subarray(1))
    split(Buffer.from('2\n'))
    assert.deepEqual(lines, ['ä1', 'b2'])
    assert.throws(() => split(Buffer.from('x'.repeat(17))), /line too long/)
    assert.throws(() => lineSplitter(() => undefined, 8)(Buffer.from(`${'y'.repeat(9)}\n`)), /line too long/)
  })

  it('queues while down, drops the oldest beyond the limit, flushes in order', () => {
    const outbox = createOutbox(() => undefined, 2)
    for (const s of ['a', 'b', 'c']) outbox.send(s)
    assert.equal(outbox.size, 2)
    const written: string[] = []
    outbox.flush({ write: (s: string) => written.push(s) } as unknown as net.Socket)
    assert.deepEqual(written, ['b', 'c'])
    assert.equal(outbox.size, 0)
  })
})
