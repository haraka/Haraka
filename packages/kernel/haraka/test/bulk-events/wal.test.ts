import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import fsp, { type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { after, describe, it, mock } from 'node:test'
import { EventWal, type WalOptions } from '../../src/bulk-events/index.ts'
import { tempDir } from './support/index.ts'

const line = (i: number) => `{"n":${i}}\n`
const lines = (from: number, to: number) => Array.from({ length: to - from }, (_, k) => line(from + k)).join('')

describe('event WAL', () => {
  const dirs: { remove(): Promise<void> }[] = []
  after(() => Promise.all(dirs.map((d) => d.remove())))
  const open = async (over: Partial<WalOptions> = {}) => {
    const t = await tempDir()
    dirs.push(t)
    const o: WalOptions = {
      dir: path.join(t.dir, 'w0'),
      segmentBytes: 1 << 20,
      maxBytes: 1 << 24,
      fsyncMs: 5,
      readers: ['a'],
      ...over,
    }
    return { o, wal: await EventWal.open(o) }
  }

  it('reads back appended lines in order, in batches, and resumes from the acknowledged position', async () => {
    const { o, wal } = await open({ readers: ['a', 'b'] })
    assert.equal(await wal.read('a', 10, 1024), null)
    assert.equal(wal.append(lines(0, 5)), true)
    await wal.flushed()
    const first = await wal.read('a', 3, 1024)
    assert.deepEqual([first?.ndjson, first?.count, first?.more], [lines(0, 3), 3, true])
    // unacknowledged: the same batch again
    assert.equal((await wal.read('a', 3, 1024))?.ndjson, lines(0, 3))
    await wal.ack('a', first?.end as never)
    const rest = await wal.read('a', 10, 1024)
    assert.deepEqual([rest?.ndjson, rest?.more], [lines(3, 5), false])
    assert.equal(wal.backlog('a'), Buffer.byteLength(lines(3, 5)))
    assert.equal(wal.backlog('b'), Buffer.byteLength(lines(0, 5)))
    await wal.close()
    const again = await EventWal.open(o)
    assert.equal((await again.read('a', 10, 1024))?.ndjson, lines(3, 5))
    assert.equal((await again.read('b', 10, 1024))?.ndjson, lines(0, 5))
    await again.close()
  })

  it('cuts a batch at maxBytes on a line boundary, and reads on past it for a longer line', async () => {
    const { wal } = await open()
    const long = `{"x":"${'y'.repeat(300)}"}\n`
    wal.append(lines(0, 10) + long)
    await wal.flushed()
    const r1 = await wal.read('a', 100, 20)
    assert.deepEqual([r1?.count, r1?.ndjson], [2, lines(0, 2)])
    await wal.ack('a', { segment: 1, offset: Buffer.byteLength(lines(0, 10)) })
    assert.equal((await wal.read('a', 100, 20))?.ndjson, long)
    await wal.close()
  })

  it('rotates segments and removes a segment once every reader passed it', async () => {
    const { o, wal } = await open({ segmentBytes: 30, readers: ['a', 'b'] })
    for (let i = 0; i < 6; i++) {
      wal.append(lines(i * 3, i * 3 + 3))
      await wal.flushed()
    }
    const segments = () => fs.readdirSync(o.dir).filter((n) => n.endsWith('.ndjson'))
    assert.equal(segments().length, 6)
    assert.equal((await wal.read('a', 100, 1 << 16))?.more, true, 'later segments hold more')
    const drain = async (reader: string) => {
      let got = ''
      for (let r = await wal.read(reader, 100, 1 << 16); r; r = await wal.read(reader, 100, 1 << 16)) {
        got += r.ndjson
        await wal.ack(reader, r.end)
      }
      return got
    }
    assert.equal(await drain('a'), lines(0, 18))
    assert.equal(segments().length, 6, 'b still needs them')
    assert.equal(await drain('b'), lines(0, 18))
    // all sent: the last segment goes too, so the size cap counts only unsent events
    assert.deepEqual(segments(), ['0000000000000007.ndjson'])
    assert.equal(wal.size, 0)
    await wal.close()
    // a restart keeps numbering after the newest segment and puts both readers at its end
    const again = await EventWal.open(o)
    assert.equal(await again.read('a', 10, 100), null)
    again.append(line(99))
    await again.flushed()
    assert.equal((await again.read('b', 10, 100))?.ndjson, line(99))
    await again.close()
  })

  it('refuses an append past maxBytes and takes appends again once the log shrinks', async () => {
    const { wal } = await open({ maxBytes: 39, segmentBytes: 20 })
    assert.equal(wal.append(lines(0, 2)), true)
    assert.equal(wal.append(lines(2, 4)), true)
    assert.equal(wal.append(line(4)), false)
    await wal.flushed()
    for (let r = await wal.read('a', 100, 100); r; r = await wal.read('a', 100, 100)) await wal.ack('a', r.end)
    assert.equal(wal.append(line(4)), true)
    await wal.close()
  })

  it('cuts a torn last line a crash left, and resets a torn or unknown cursor to the oldest segment', async () => {
    const { o, wal } = await open({ readers: ['a', 'b'] })
    wal.append(lines(0, 3))
    await wal.flushed()
    const r = await wal.read('a', 1, 100)
    await wal.ack('a', r?.end as never)
    await wal.close()
    const seg = path.join(o.dir, '0000000000000001.ndjson')
    await fsp.appendFile(seg, '{"torn":')
    await fsp.writeFile(path.join(o.dir, 'cursor-b.json'), '{"segm')
    await fsp.writeFile(path.join(o.dir, 'cursor-gone.json'), '{"segment":1,"offset":0}')
    const again = await EventWal.open({ ...o, readers: ['a', 'b'] })
    assert.equal(await fsp.readFile(seg, 'utf8'), lines(0, 3))
    assert.equal((await again.read('a', 10, 100))?.ndjson, lines(1, 3))
    assert.equal((await again.read('b', 10, 100))?.ndjson, lines(0, 3))
    assert.equal(fs.existsSync(path.join(o.dir, 'cursor-gone.json')), false, 'a removed sink holds nothing')
    await again.close()
  })

  it('a segment of only a torn line is emptied', async () => {
    const { o, wal } = await open()
    await wal.close()
    await fsp.writeFile(path.join(o.dir, '0000000000000001.ndjson'), 'x'.repeat(70 * 1024))
    const again = await EventWal.open(o)
    assert.equal(again.size, 0)
    await again.close()
  })

  it('appends over several event-loop turns within writeMs go to disk in one write', async () => {
    const { o, wal } = await open({ writeMs: 50 })
    const probe = await fsp.open(path.join(o.dir, 'probe'), 'w')
    const proto = Object.getPrototypeOf(probe) as { write: FileHandle['write'] }
    await probe.close()
    let writes = 0
    const real = proto.write
    const m = mock.method(proto, 'write', function (this: FileHandle, ...args: unknown[]) {
      writes++
      return (real as (...a: unknown[]) => Promise<unknown>).apply(this, args)
    })
    try {
      for (let i = 0; i < 3; i++) {
        wal.append(line(i))
        await new Promise((resolve) => setImmediate(resolve))
      }
      await wal.flushed()
    } finally {
      m.mock.restore()
    }
    assert.equal(writes, 1)
    assert.equal((await wal.read('a', 10, 100))?.ndjson, lines(0, 3))
    await wal.close()
  })

  it('lines still queued when the process dies of an exception are written as it exits', async () => {
    const { o, wal } = await open()
    await wal.close()
    const child = spawn(
      process.execPath,
      [path.join(import.meta.dirname, 'fixtures', 'wal-crash-child.ts'), o.dir, '3'],
      {
        stdio: 'ignore',
      },
    )
    const [code] = (await once(child, 'exit')) as [number]
    assert.equal(code, 1)
    const again = await EventWal.open(o)
    assert.equal((await again.read('a', 10, 1024))?.ndjson, lines(0, 3))
    await again.close()
  })

  it('a failed write leaves no torn line and reports the lines it lost', async () => {
    const lost: [string, number][] = []
    const { o, wal } = await open({ onError: (err, n) => void lost.push([err.message, n]) })
    wal.append(line(0))
    await wal.flushed()
    const probe = await fsp.open(path.join(o.dir, 'probe'), 'w')
    const proto = Object.getPrototypeOf(probe) as { write: FileHandle['write'] }
    await probe.close()
    const real = proto.write
    let calls = 0
    const m = mock.method(proto, 'write', function (this: FileHandle, buf: Buffer, off: number) {
      if (++calls === 1)
        return (real as unknown as (b: Buffer, o: number, l: number) => Promise<unknown>).call(this, buf, off, 3)
      return Promise.reject(Object.assign(new Error('no space'), { code: 'ENOSPC' }))
    })
    try {
      wal.append(line(1))
      wal.append(line(2))
      await wal.flushed()
    } finally {
      m.mock.restore()
    }
    assert.deepEqual(lost, [['no space', 2]])
    wal.append(line(3))
    await wal.flushed()
    assert.equal((await wal.read('a', 10, 100))?.ndjson, line(0) + line(3))
    assert.equal(wal.size, Buffer.byteLength(line(0) + line(3)))
    await wal.close()
  })

  it('wait resolves on the next append or on abort; fsync off writes without syncing', async () => {
    const { wal } = await open({ fsyncMs: 0 })
    const ac = new AbortController()
    const waited = wal.wait(ac.signal)
    wal.append(line(0))
    await wal.flushed()
    await waited
    const aborted = wal.wait(ac.signal)
    ac.abort()
    await aborted
    await wal.wait(ac.signal)
    await wal.close()
  })
})
