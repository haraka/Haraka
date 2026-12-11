import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { headerValue, stripHeader } from '../../src/outbound/index.ts'

const stream = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(Buffer.from(ch, 'latin1'))
      c.close()
    },
  })

const text = async (s: ReadableStream<Uint8Array>) =>
  Buffer.from(await new Response(s).arrayBuffer()).toString('latin1')

describe('headerValue', () => {
  it('finds the first field, unfolded and trimmed, by any case', () => {
    const h = 'From: a@b\r\nx-haraka-pool:  bulk\r\n\tmore\r\nX-Haraka-Pool: second\r\nbroken line'
    assert.equal(headerValue(h, 'X-Haraka-Pool'), 'bulk\tmore')
    assert.equal(headerValue(h, 'Subject'), null)
    assert.equal(headerValue(' folded first\r\n', 'x'), null)
  })
})

describe('stripHeader', () => {
  it('drops every instance of the field, folded lines included, across chunks', async () => {
    const out = await text(
      stripHeader(
        stream('From: a\r\nX-Pool: one\r\n  two\r\nSub', 'ject: s\r\nx-pool: 3\r\n\r\nX-Pool: in body\r\n'),
        'X-Pool',
      ),
    )
    assert.equal(out, 'From: a\r\nSubject: s\r\n\r\nX-Pool: in body\r\n')
  })

  it('handles bare LF, a message of headers only, and leaves other fields alone', async () => {
    assert.equal(await text(stripHeader(stream('A: 1\nX-Pool: 2\n\nbody'), 'x-pool')), 'A: 1\n\nbody')
    assert.equal(await text(stripHeader(stream('A: 1\r\nX-Pool: 2\r\n'), 'X-Pool')), 'A: 1\r\n')
    assert.equal(await text(stripHeader(stream('X-Pools: 1\r\n\r\n'), 'X-Pool')), 'X-Pools: 1\r\n\r\n')
    assert.equal(await text(stripHeader(stream(''), 'X-Pool')), '')
  })

  it('passes a header block over the bound through unchanged', async () => {
    const big = `X-Pool: 1\r\nA: ${'x'.repeat(100)}\r\n`
    assert.equal(await text(stripHeader(stream(big, '\r\nbody'), 'X-Pool', 50)), `${big}\r\nbody`)
  })
})
