import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import diagnostics_channel from 'node:diagnostics_channel'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { FRAME, SPOOL_WINDOW, Spool, spoolFiles, type SpoolReader, SpoolPause } from '../../src/core/spool.ts'
import { dir, gated, text, visible, withOpen } from './support.ts'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-spool-test-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const all = async (it: AsyncIterable<Buffer>) => {
  const parts: Buffer[] = []
  for await (const c of it) parts.push(c)
  return Buffer.concat(parts)
}

/** A connection noting the inputs it was asked to submit. */
function reader() {
  const inputs: string[] = []
  const conn: SpoolReader & { readonly inputs: string[] } = {
    id: 'C1',
    inputs,
    submit: (input) => void inputs.push(input.type),
  }
  return { conn, pause: new SpoolPause(conn) }
}

describe('Spool', () => {
  it('reads back what it wrote, in any range, before and after end, from an unlinked file', async () => {
    const d = dir(tmp)
    const s = new Spool(d)
    const data = randomBytes(FRAME * 3 + 1234)
    for (let off = 0; off < data.length; off += 7777) s.write(data.subarray(off, off + 7777))
    assert.equal(s.size, data.length)
    assert.deepEqual(await all(s.read(10, FRAME * 2 + 5)), data.subarray(10, FRAME * 2 + 5))
    assert.deepEqual(await all(s.read(FRAME * 3, data.length)), data.subarray(FRAME * 3), 'the frame still filling')
    await s.end()
    assert.equal(s.backlog, 0)
    assert.deepEqual(fs.readdirSync(d), [], 'no name on disk')
    assert.deepEqual(await all(s.read(0, data.length)), data)
    assert.deepEqual(await all(s.read(FRAME * 3, data.length)), data.subarray(FRAME * 3))
    assert.deepEqual(await all(s.read(FRAME, FRAME)), Buffer.alloc(0))
    await s.close()
    await s.close()
    await assert.rejects(all(s.read(0, 10)))
  })

  it('writes only ciphertext, and a damaged or cut frame fails to read', async () => {
    const name = path.join(dir(tmp), 'kept')
    await withOpen(visible(name), async () => {
      const s = new Spool(tmp)
      const marker = Buffer.from('PLAINTEXT-MARKER '.repeat(8000))
      s.write(marker)
      await s.end()
      const raw = fs.readFileSync(name)
      assert.equal(raw.includes('PLAINTEXT-MARKER'), false)
      assert.equal(raw.length, marker.length + 3 * 16, 'a 16-byte tag per frame')
      const fd = fs.openSync(name, 'r+')
      fs.writeSync(fd, Buffer.from([(raw[FRAME + 16 + 100] as number) ^ 1]), 0, 1, FRAME + 16 + 100)
      // OpenSSL's wording differs by version (Node 27: "bad decrypt")
      await assert.rejects(all(s.read(FRAME + 16, FRAME + 20)))
      assert.equal((await all(s.read(0, 10))).toString(), 'PLAINTEXT-')
      fs.ftruncateSync(fd, raw.length - 4)
      fs.closeSync(fd)
      await assert.rejects(all(s.read(marker.length - 1, marker.length)))
      await s.close()
    })
  })

  it('reports an open failure: writes are dropped, end rejects, readers fail', async () => {
    const s = new Spool(path.join(tmp, 'missing', 'dir'))
    s.write(Buffer.from('x'.repeat(FRAME + 1)))
    await assert.rejects(s.end(), /ENOENT/)
    assert.match(String(s.error), /ENOENT/)
    s.write(Buffer.from('more'))
    assert.equal(s.size, FRAME + 1)
    await s.drained(0)
    await assert.rejects(all(s.read(0, 1)))
    await s.close()
  })

  it('reports a write failure', async () => {
    const d = dir(tmp)
    const ro = path.join(d, 'ro')
    fs.writeFileSync(ro, '')
    await withOpen(
      () => fsp.open(ro, 'r'),
      async () => {
        const s = new Spool(d)
        s.write(randomBytes(FRAME * 2))
        await assert.rejects(s.end())
        assert.equal(s.backlog, 0)
        await s.close()
      },
    )
  })

  it('reports a short write', async () => {
    const realOpen = spoolFiles.open
    await withOpen(
      async (d) => {
        const real = await realOpen(d)
        return new Proxy(real, {
          get(target, prop) {
            if (prop === 'writev') return async () => ({ bytesWritten: 1, buffers: [] })
            const v = Reflect.get(target, prop)
            return typeof v === 'function' ? v.bind(target) : v
          },
        })
      },
      async () => {
        const s = new Spool(dir(tmp))
        s.write(randomBytes(FRAME))
        await assert.rejects(s.end(), /short write \(1 of 65552 bytes\)/)
        await s.close()
      },
    )
  })

  it('holds its backlog in memory while the disk is slow, and drained() waits for it', async () => {
    const g = gated()
    await withOpen(g.open, async () => {
      const s = new Spool(dir(tmp))
      s.write(randomBytes(FRAME * 40))
      let done = false
      const drained = s.drained(FRAME * 4).then(() => {
        done = true
      })
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(done, false)
      assert.equal(s.backlog, FRAME * 40)
      g.release()
      await drained
      assert.ok(s.backlog <= FRAME * 4)
      const closing = s.close()
      await closing
      await s.drained(0)
    })
  })
})

describe('Spool.stream', () => {
  it('yields the range as a stream, cancels without reading the rest, and fails after close', async () => {
    const s = new Spool(dir(tmp))
    const data = randomBytes(FRAME * 2 + 10)
    s.write(data)
    await s.end()
    assert.deepEqual(Buffer.from(await text(s.stream())), data)
    assert.deepEqual(Buffer.from(await text(s.stream(FRAME - 3, FRAME + 5))), data.subarray(FRAME - 3, FRAME + 5))
    const stopped = s.stream().getReader()
    await stopped.read()
    await stopped.cancel()
    await s.close()
    await assert.rejects(text(s.stream(0, 1)))
  })
})

describe('SpoolPause', () => {
  it('pauses the reader once the backlog is over the window, and resumes at half', async () => {
    const g = gated()
    await withOpen(g.open, async () => {
      const { conn, pause } = reader()
      const s = new Spool(dir(tmp))
      assert.equal(pause.paused, false)
      s.write(randomBytes(SPOOL_WINDOW + 1))
      pause.check(s)
      assert.equal(pause.paused, true)
      assert.deepEqual(conn.inputs, ['pause-reading'])
      pause.check(s)
      assert.deepEqual(conn.inputs, ['pause-reading'], 'no second pause')
      g.release()
      await s.end()
      assert.equal(pause.paused, false)
      assert.deepEqual(conn.inputs, ['pause-reading', 'resume-reading'])
      await s.close()
    })
  })

  it('leaves a spool within the window alone, and publishes the pause under the connection id', async () => {
    const { conn, pause } = reader()
    const seen: string[] = []
    const note = (m: unknown) => void seen.push((m as { session: string }).session)
    diagnostics_channel.subscribe('haraka:spool:pause', note)
    try {
      const quick = new Spool(dir(tmp))
      quick.write(randomBytes(SPOOL_WINDOW))
      pause.check(quick)
      pause.check(null)
      assert.equal(pause.paused, false)
      assert.deepEqual(conn.inputs, [])
      assert.deepEqual(seen, [])
      const g = gated()
      await withOpen(g.open, async () => {
        const slow = new Spool(dir(tmp))
        slow.write(randomBytes(SPOOL_WINDOW + FRAME))
        pause.check(slow)
        assert.equal(pause.paused, true)
        assert.deepEqual(seen, ['C1'])
        g.release()
        await slow.end()
        await slow.close()
      })
    } finally {
      diagnostics_channel.unsubscribe('haraka:spool:pause', note)
    }
  })
})
