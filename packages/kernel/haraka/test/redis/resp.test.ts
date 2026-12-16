import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createRespParser, encodeCommand, RespError } from '../../src/redis/resp.ts'

describe('RESP2', () => {
  it('encodes commands as arrays of bulk strings, counting bytes', () => {
    assert.equal(encodeCommand(['PUBLISH', 'ch', 'ä']), '*3\r\n$7\r\nPUBLISH\r\n$2\r\nch\r\n$2\r\nä\r\n')
  })

  it('parses every reply type, across chunk boundaries', () => {
    const wire = Buffer.from(
      '+OK\r\n-ERR bad\r\n:42\r\n$-1\r\n*-1\r\n$6\r\nhällo\r\n*2\r\n*1\r\n:1\r\n$0\r\n\r\n',
      'utf8',
    )
    for (const size of [1, 3, wire.length]) {
      const parse = createRespParser()
      const values = []
      for (let i = 0; i < wire.length; i += size) values.push(...parse(wire.subarray(i, i + size)))
      assert.deepEqual(values, ['OK', new RespError('ERR bad'), 42, null, null, 'hällo', [[1], '']])
      assert.ok(values[1] instanceof RespError)
    }
  })

  it('rejects an unknown type byte', () => {
    assert.throws(() => createRespParser()(Buffer.from('?\r\n')), RespError)
  })

  it('rejects oversized frames to bound memory', () => {
    const parse = createRespParser()
    assert.throws(() => parse(Buffer.from(`$${64 * 1024 * 1024}\r\n`)), /too large|limit/i)
    assert.throws(() => parse(Buffer.alloc(17 * 1024 * 1024, 0x41)), /too large|limit/i)
    assert.throws(() => createRespParser()(Buffer.from('$1x\r\n')), RespError)
  })

  it('reads a large reply in linear time, however many chunks it comes in', () => {
    const body = Buffer.alloc(8 << 20, 0x61)
    const wire = Buffer.concat([Buffer.from(`*2\r\n$${body.length}\r\n`), body, Buffer.from('\r\n:7\r\n')])
    const feed = (chunk: number) => {
      const parse = createRespParser()
      const values = []
      for (let i = 0; i < wire.length; i += chunk) values.push(...parse(wire.subarray(i, i + chunk)))
      assert.equal(values.length, 1)
      assert.equal((values[0] as [string, number])[1], 7)
    }
    // One reply in 8 chunks and in 128: re-joining what arrived at each chunk costs about 16 times as much in 128. The
    // bytes are the same, so a size that outgrows a busy CI runner's caches does not skew the ratio; the chunk
    // sizes take turns, so neither gets the busy moments or the warm-up alone.
    const chunks = [1 << 20, 64 << 10]
    const best = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY]
    for (let round = 0; round < 7; round++) {
      for (const [i, chunk] of chunks.entries()) {
        const started = performance.now()
        feed(chunk)
        best[i] = Math.min(best[i] as number, performance.now() - started)
      }
    }
    const ratio = (best[1] as number) / (best[0] as number)
    assert.ok(ratio < 6, `16× the chunks took ${ratio.toFixed(1)}× as long`)
  })
})
