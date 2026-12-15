import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import type { BodyStreamOptions } from '#core'
import { FRAME, type Spool } from '#core/spool'
import { BodyBudget, MessageBody } from '../src/smtp/body.ts'
import { dir, gated, text, withOpen } from './core/support.ts'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-body-spool-test-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const message = (n: number) =>
  Buffer.from(
    `Subject: spooled\r\nX-Two: a\r\n folded\r\n\r\n` +
      Array.from({ length: n }, (_, i) => `${i % 7 === 0 ? '.' : ''}line ${i}\r${i % 5 === 0 ? '' : '\n'}`).join('') +
      'tail\r',
  )

const OPTIONS: BodyStreamOptions[] = [
  {},
  { edited: false },
  { skipHeaders: true },
  { skipHeaders: true, edited: false },
  { lineEndings: 'lf' },
  { dotStuffed: true, endingDot: true },
  { lineEndings: 'lf', dotStuffed: true, endingDot: true, skipHeaders: true },
  { endingDot: true },
]

function fill(b: MessageBody, bytes: Buffer, chunk: number) {
  for (let off = 0; off < bytes.length; off += chunk) assert.equal(b.push(bytes.subarray(off, off + chunk)), true)
}

describe('MessageBody spooled', () => {
  it('reads the same bytes as a body in memory, for every option, chunking and threshold', async () => {
    const bytes = message(20_000)
    const ram = new MessageBody()
    fill(ram, bytes, 4096)
    await ram.end()
    ram.headers.add('X-Edit', 'yes')
    for (const [after, chunk] of [
      [0, 1000],
      [10, 65_536],
      [50_000, 3],
    ] as const) {
      const d = dir(tmp)
      const b = new MessageBody(undefined, { after, dir: d })
      fill(b, bytes.subarray(0, 200_000), chunk)
      fill(b, bytes.subarray(200_000), 65_536)
      assert.equal(b.spooled, true)
      await b.end()
      assert.equal(b.failed, null)
      b.headers.add('X-Edit', 'yes')
      assert.deepEqual(fs.readdirSync(d), [])
      for (const o of OPTIONS) {
        assert.deepEqual(await text(b.stream(o)), await text(ram.stream(o)), JSON.stringify({ after, chunk, o }))
        assert.deepEqual(Buffer.from(await b.bytes(o)), Buffer.from(await ram.bytes(o)))
      }
      assert.equal(JSON.stringify(await b.mime()), JSON.stringify(await ram.mime()))
      const ac = new AbortController()
      ac.abort()
      await assert.rejects(b.bytes({}, ac.signal))
      await b.dispose()
      await assert.rejects(b.bytes())
    }
  })

  it('stops a reader early without reading the rest', async () => {
    const b = new MessageBody(undefined, { after: 0, dir: dir(tmp) })
    fill(b, message(30_000), 65_536)
    await b.end()
    const reader = b.stream().getReader()
    assert.equal((await reader.read()).done, false)
    await reader.cancel()
    await b.dispose()
  })

  it('moves to the spool when the process budget is full, and returns its bytes', async () => {
    const budget = new BodyBudget(100)
    const b = new MessageBody(undefined, { after: 1 << 20, dir: dir(tmp) }, budget)
    b.push(Buffer.from('Subject: x\r\n\r\n'))
    assert.equal(budget.used, 14)
    b.push(Buffer.from('y'.repeat(200)))
    assert.equal(b.spooled, true)
    assert.equal(budget.used, 0)
    await b.end()
    assert.equal(Buffer.from(await b.bytes({ skipHeaders: true })).toString(), 'y'.repeat(200))
    await b.dispose()
    // spooling off (v3 spool_after = -1): the chunk is refused
    const never = new MessageBody(undefined, { after: -1, dir: '' }, budget)
    assert.equal(never.push(Buffer.from('x'.repeat(90))), true)
    assert.equal(never.push(Buffer.from('x'.repeat(20))), false)
    await never.dispose()
    assert.equal(budget.used, 0)
  })

  it('reports a spool that cannot be written', async () => {
    const b = new MessageBody(undefined, { after: 0, dir: path.join(tmp, 'nope') })
    b.push(Buffer.from('Subject: x\r\n\r\nbody'))
    await b.end()
    assert.match(String(b.failed), /ENOENT/)
    assert.equal(b.spool?.backlog ?? 0, 0)
    await b.dispose()
  })

  it('leaves the spool for a replaced body', async () => {
    const b = new MessageBody(undefined, { after: 0, dir: dir(tmp) })
    fill(b, message(100), 50)
    await b.end()
    b.replaceBody(Buffer.from('new body\r\n'))
    assert.equal(b.spooled, false)
    assert.equal(Buffer.from(await b.bytes()).toString(), 'Subject: spooled\r\nX-Two: a\r\n folded\r\n\r\nnew body\r\n')
  })

  it('counts a replaced body against the process budget in place of the old one', async () => {
    const budget = new BodyBudget(1000)
    const b = new MessageBody(undefined, { after: 1 << 20, dir: dir(tmp) }, budget)
    b.push(Buffer.from('Subject: x\r\n\r\nold\r\n'))
    await b.end()
    b.replaceBody(Buffer.from('n'.repeat(300)))
    assert.equal(budget.used, 14 + 300)
    await b.dispose()
    assert.equal(budget.used, 0)
    const spooled = new MessageBody(undefined, { after: 0, dir: dir(tmp) }, budget)
    spooled.push(Buffer.from('Subject: x\r\n\r\nold\r\n'))
    await spooled.end()
    spooled.replaceBody(Buffer.from('n'.repeat(300)))
    assert.equal(budget.used, 14 + 300)
    // over the budget: nothing to refuse, so nothing counted
    spooled.replaceBody(Buffer.from('n'.repeat(2000)))
    assert.equal(budget.used, 0)
    await spooled.dispose()
    assert.equal(budget.used, 0)
  })

  it('splits a header block without a blank line at 1 MiB, spooled or not', async () => {
    const line = Buffer.from(`X-Long: ${'x'.repeat(54)}\r\n`)
    const big = Buffer.concat([...Array.from({ length: (1 << 20) / 64 + 1 }, () => line), Buffer.from('end')])
    for (const b of [new MessageBody(undefined, { after: 0, dir: dir(tmp) }), new MessageBody()]) {
      fill(b, big, 10_000)
      await b.end()
      assert.equal(b.headers.get('x-long').length, (1 << 20) / 64)
      assert.equal(Buffer.from(await b.bytes({ skipHeaders: true })).toString(), `${line}end`)
      assert.deepEqual(Buffer.from(await b.bytes({ edited: false })), big)
      await b.dispose()
    }
    const noLf = new MessageBody(undefined, { after: 0, dir: dir(tmp) })
    fill(noLf, Buffer.alloc((1 << 20) + 10, 0x61), 65_536)
    await noLf.end()
    assert.equal(noLf.headers.fields().length, 0)
    assert.equal((await noLf.bytes({ skipHeaders: true })).length, (1 << 20) + 10)
    await noLf.dispose()
  })

  it('keeps the backlog in memory while the disk is slow', async () => {
    const g = gated()
    await withOpen(g.open, async () => {
      const b = new MessageBody(undefined, { after: 0, dir: dir(tmp) })
      fill(b, message(50_000), 65_536)
      const spool = b.spool as Spool
      assert.ok(spool.backlog > 0)
      let drained = false
      const waiting = spool.drained(FRAME).then(() => {
        drained = true
      })
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(drained, false)
      g.release()
      await waiting
      await b.end()
      assert.equal(spool.backlog, 0)
      await b.dispose()
    })
  })
})
