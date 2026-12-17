import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { bounded, waitFor } from '@haraka/testing'
import { SPOOL_WINDOW, spoolFiles } from '#core/spool'
import { definePlugin } from 'haraka'
import type { MessageBody } from '../src/smtp/body.ts'
import { Client, start } from './support.ts'

describe('listener connection caps (smtp.ini [listener:*])', () => {
  it('answers 421 to a connection over max_connections_per_ip and accepts again once one closes', async () => {
    const s = await start({
      smtp: { 'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none', max_connections_per_ip: 2 } },
    })
    const a = await Client.connect(s.port)
    const b = await Client.connect(s.port)
    await a.read()
    await b.read()
    const c = await Client.connect(s.port)
    assert.equal(await c.read(), '421 4.7.0 Too many connections, try again later')
    a.close()
    // the listener counts a connection out once it sees the close; until then a new one is refused, counting nothing
    const d = await waitFor(async () => {
      const next = await Client.connect(s.port)
      if (/^220 /.test(await next.read())) return next
      next.close()
      return undefined
    }, 'a 220 once a connection closed')
    b.close()
    d.close()
    assert.match(s.log.text(), /refused 127\.0\.0\.1: 2 connections from 127\.0\.0\.1 \(max 2\)/)
    await s.stop()
  })
})

const queued = definePlugin({ name: 'queued', hooks: { queue: () => ({ id: 'Q1', text: 'queued' }) } })

describe('message memory budget (smtp.ini max_message_memory)', () => {
  it('answers 452 4.3.1 to a body that does not fit with spooling off, and frees what each transaction held', async () => {
    const s = await start(
      {
        smtp: { main: { host_list: 'example.com', max_message_memory: 4096 } },
        connection: { main: { spool_after: -1 } },
        plugins: ['queued'],
      },
      { plugins: [queued] },
    )
    const send = async (c: Client, body: string) => {
      await c.send('MAIL FROM:<a@b.test>')
      await c.send('RCPT TO:<x@example.com>')
      assert.match(await c.send('DATA'), /^354/)
      c.write(`Subject: x\r\n\r\n${body}\r\n.\r\n`)
      return c.read()
    }
    const a = await Client.connect(s.port)
    await a.read()
    await a.send('EHLO a.test')
    assert.equal(await send(a, 'y'.repeat(6000)), '452 4.3.1 Insufficient system storage, try again later')
    // the refused transaction released its bytes: two 3 KB bodies in turn both fit
    assert.match(await send(a, 'z'.repeat(3000)), /^250 /)
    assert.match(await send(a, 'z'.repeat(3000)), /^250 /)
    // a connection that drops mid-DATA releases its bytes too
    const b = await Client.connect(s.port)
    await b.read()
    await b.send('EHLO b.test')
    await b.send('MAIL FROM:<a@b.test>')
    await b.send('RCPT TO:<x@example.com>')
    await b.send('DATA')
    b.write(`Subject: x\r\n\r\n${'w'.repeat(3000)}\r\n`)
    await new Promise((r) => setTimeout(r, 50))
    const aborted = new Promise((resolve) => {
      const ended = (m: unknown) => {
        if ((m as { outcome: string }).outcome !== 'aborted') return
        diagnostics_channel.unsubscribe('haraka:transaction:end', ended)
        resolve(m)
      }
      diagnostics_channel.subscribe('haraka:transaction:end', ended)
    })
    b.close()
    await bounded(aborted, "the dropped connection's transaction to end")
    assert.match(await send(a, 'z'.repeat(3000)), /^250 /)
    assert.match(s.log.text(), /message memory full \(\d+ of 4096 bytes\): 452 at end of data/)
    a.close()
    await s.stop()
  })
})

describe('message spool (connection.ini spool_after, spool_dir)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-spool-caps-'))
  after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  let txn: { body: MessageBody | null } | null = null
  const sizes: number[] = []
  const watch = definePlugin({
    name: 'watch',
    hooks: {
      data: (ctx) => {
        txn = ctx.txn as unknown as { body: MessageBody | null }
      },
      async queue(ctx) {
        const body = ctx.txn.body as NonNullable<typeof ctx.txn.body>
        sizes.push((await body.bytes({ skipHeaders: true })).length)
        return { id: 'Q1', text: `queued ${body.spooled ? 'spooled' : 'in memory'}` }
      },
    },
  })
  const send = async (c: Client, body: Buffer) => {
    await c.send('MAIL FROM:<a@b.test>')
    await c.send('RCPT TO:<x@example.com>')
    assert.match(await c.send('DATA'), /^354/)
    c.write(Buffer.concat([Buffer.from('Subject: x\r\n\r\n'), body, Buffer.from('.\r\n')]))
    return c.read()
  }
  /** `n` bytes of 100-byte lines. */
  const lines = (n: number) => Buffer.from(`${'a'.repeat(98)}\r\n`.repeat(n / 100))

  it('spools a body past spool_after, or when the memory budget is full, and leaves no file', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'd-'))
    const s = await start(
      {
        smtp: { main: { host_list: 'example.com', max_message_memory: 4096 } },
        connection: { main: { spool_after: 10_000, spool_dir: dir } },
        plugins: ['watch'],
      },
      { plugins: [watch] },
    )
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO a.test')
    assert.match(await send(c, lines(3000)), /^250 2\.0\.0 queued in memory \(\S+\)$/)
    assert.match(await send(c, lines(6000)), /^250 2\.0\.0 queued spooled \(\S+\)$/, 'over the 4096-byte budget')
    assert.match(await send(c, lines(20_000)), /^250 2\.0\.0 queued spooled \(\S+\)$/, 'over spool_after')
    assert.deepEqual(sizes.splice(0), [3000, 6000, 20_000])
    assert.deepEqual(fs.readdirSync(dir), [])
    assert.doesNotMatch(s.log.text(), /message memory full/)
    c.close()
    await s.stop()
  })

  it('answers 452 4.3.1 when the spool cannot be written', async () => {
    const s = await start(
      {
        connection: { main: { spool_after: 0, spool_dir: path.join(tmp, 'missing') } },
        plugins: ['watch'],
      },
      { plugins: [watch] },
    )
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO a.test')
    assert.equal(await send(c, lines(100)), '452 4.3.1 Insufficient system storage, try again later')
    assert.match(s.log.text(), /message spool failed: ENOENT/)
    c.close()
    await s.stop()
  })

  it('stops reading the socket while the spool is behind, so memory stays bounded, then takes the rest', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const realOpen = spoolFiles.open
    spoolFiles.open = async (d) => {
      const real = await realOpen(d)
      return new Proxy(real, {
        get(target, prop) {
          if (prop === 'writev')
            return async (...args: Parameters<typeof real.writev>) => {
              await gate
              return target.writev(...args)
            }
          const v = Reflect.get(target, prop)
          return typeof v === 'function' ? v.bind(target) : v
        },
      })
    }
    try {
      const s = await start(
        {
          smtp: { main: { host_list: 'example.com', max_message_bytes: 0 } },
          connection: { main: { spool_after: 0, spool_dir: tmp } },
          plugins: ['watch'],
        },
        { plugins: [watch] },
      )
      const c = await Client.connect(s.port)
      await c.read()
      await c.send('EHLO a.test')
      const total = 32_000_000
      const reply = send(c, lines(total))
      // the server stops taking bytes: the body stops growing well short of the message
      let last = -1
      await waitFor(async () => {
        await new Promise((r) => setTimeout(r, 200))
        const size = txn?.body?.size ?? 0
        const stable = size > 0 && size === last
        last = size
        return stable || undefined
      }, 'the body to stop growing')
      const body = txn?.body as MessageBody
      assert.ok(body.size < 4 << 20, `read ${body.size} of ${total} bytes`)
      const backlog = body.spool?.backlog ?? 0
      assert.ok(backlog <= SPOOL_WINDOW + (256 << 10), `backlog ${backlog}`)
      release()
      assert.match(await reply, /^250 2\.0\.0 queued spooled \(\S+\)$/)
      assert.deepEqual(sizes.splice(0), [total])
      c.close()
      await s.stop()
    } finally {
      spoolFiles.open = realOpen
      release()
    }
  })
})

describe('recipients per transaction (smtp.ini max_recipients)', () => {
  it('answers 452 4.5.3 past the limit, so one transaction cannot fan out without bound', async () => {
    const s = await start({ smtp: { main: { host_list: 'example.com', max_recipients: 2 } } })
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO a.test')
    await c.send('MAIL FROM:<a@b.test>')
    assert.match(await c.send('RCPT TO:<x@example.com>'), /^250/)
    assert.match(await c.send('RCPT TO:<postmaster>'), /^250/)
    assert.equal(await c.send('RCPT TO:<z@example.com>'), '452 4.5.3 Too many recipients')
    assert.equal(await c.send('RCPT TO:<postmaster>'), '452 4.5.3 Too many recipients')
    c.close()
    await s.stop()
  })
})
