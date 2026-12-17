import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { openSpoolBytes, spoolFiles } from 'haraka/core/spool'
import type { ListenerName, Logger, SessionId } from 'haraka/core'
import { StoreError } from '#store'
import { createWireDriver, type ProtocolHandler, type RunningListener } from 'haraka/wire'
import { waitFor } from '@haraka/testing'
import { lmtpSend } from '../../../../../conformance/clients/lmtp.ts'
import { assertLogIds, LogCapture, writerSource } from '../../../../../tools/log-ids/index.ts'
import {
  createDeliverService,
  createLmtpHandler,
  type DeliverService,
  type LmtpHandlerOptions,
} from '../../src/deliver/index.ts'
import { reply } from '../../src/deliver/replies.ts'
import { memoryDirectory } from './support/directory.ts'
import { counts, eventSummary, localEvents, logger, MESSAGE, memoryStore, stored } from './support/harness.ts'

async function serve(
  handler: ProtocolHandler<unknown, unknown>,
  log: Logger,
  newId?: () => SessionId,
): Promise<RunningListener & { port: number }> {
  const listener = await createWireDriver(newId ? { newId } : {}).listen(
    {
      options: {
        listener: { name: 'lmtp' as ListenerName, protocol: 'lmtp', host: '127.0.0.1', port: 0, implicitTls: false },
        tls: { mode: 'none', certStore: { name: 'none', lookup: async () => null } },
        proxy: { enabled: false, versions: [1, 2], trusted: [], headerTimeoutMs: 30_000 },
        timeouts: { idleMs: 30_000, writeStallMs: 30_000 },
        backpressure: { readHighWaterMark: 1 << 20, writeHighWaterMark: 1 << 20, corkPerTurn: true },
        logProtocol: false,
      },
      reusePort: false,
      backlog: 16,
      handler,
    },
    log,
  )
  return Object.assign(listener, { port: listener.info.port })
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-lmtp-test-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

/** Swaps the spool's file seam for one test. */
async function withOpen<T>(open: typeof spoolFiles.open, fn: () => Promise<T>): Promise<T> {
  const real = spoolFiles.open
  spoolFiles.open = open
  try {
    return await fn()
  } finally {
    spoolFiles.open = real
  }
}

/** A spool file kept under its name, so the test can read what was written. */
const visible = (name: string) => () => fs.promises.open(name, 'w+')

/** The real spool file, with every write held until `release()`. */
function gated() {
  const realOpen = spoolFiles.open
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const open: typeof spoolFiles.open = async (d) => {
    const real = await realOpen(d)
    return new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'writev')
          return async (...args: Parameters<typeof real.writev>) => {
            await gate
            return target.writev(...args)
          }
        const v = Reflect.get(target, prop, receiver)
        return typeof v === 'function' ? v.bind(target) : v
      },
    })
  }
  return { open, release: () => release() }
}

/** `n` bytes of body lines. */
const lines = (n: number) => `${'b'.repeat(98)}\r\n`.repeat(Math.floor(n / 100))

function setup(extra: Partial<LmtpHandlerOptions> = {}, onLine?: (l: string) => void) {
  const directory = memoryDirectory({
    principals: [
      { name: 'alice', emails: ['alice@example.com'] },
      { name: 'bob', emails: ['bob@example.com'] },
      { name: 'carol', emails: ['carol@example.com'] },
    ],
    aliases: { 'sales@example.com': ['bob@example.com'] },
    domains: [{ name: 'example.com' }],
  })
  const store = memoryStore()
  const { log, lines } = logger(onLine)
  const deliver = createDeliverService({ directory, store, log })
  const handler = createLmtpHandler({ deliver, me: 'lmtp.test', ...extra }) as ProtocolHandler<unknown, unknown>
  return { directory, store, log, lines, deliver, handler }
}

/** A raw client: send lines, read until a final reply line count is reached. */
async function raw(port: number, script: (send: (s: string, replies?: number) => Promise<string[]>) => Promise<void>) {
  const socket = net.connect(port, '127.0.0.1')
  socket.setEncoding('latin1')
  let buf = ''
  let wake: () => void = () => {}
  socket.on('data', (c: string) => {
    buf += c
    wake()
  })
  const finals = async (n: number) => {
    for (;;) {
      const lines = buf.split('\r\n')
      const done = lines.slice(0, -1).filter((l) => /^\d{3} /.test(l)).length
      if (done >= n) {
        const out = lines.slice(0, -1)
        buf = lines[lines.length - 1] as string
        return out
      }
      await new Promise<void>((r) => {
        wake = r
      })
    }
  }
  await finals(1)
  await script(async (s, replies = 1) => {
    socket.write(s)
    return finals(replies)
  })
  socket.end()
}

describe('LMTP-in', () => {
  it("renames fields claiming this server's authserv-id unless the front MTA goes by it (RFC 8601 §5)", async () => {
    const forged =
      'Authentication-Results: front.test; dkim=pass header.d=bank.test\r\n' +
      'Authentication-Results: (x) LMTP.test;\r\n\tdmarc=pass header.from=bank.test\r\n'
    for (const [front, kept] of [
      [null, 1],
      ['front.test', 1],
      ['lmtp.test', 2],
    ] as const) {
      const s = setup({ authserv: { own: () => 'lmtp.test', front: () => front } })
      const server = await serve(s.handler, s.log)
      try {
        await lmtpSend(server.port, ['alice@example.com'], `${forged}${MESSAGE}`)
        const got = await stored(s.store, 'alice', 'INBOX')
        assert.equal(got.match(/^Authentication-Results:/gm)?.length, kept, String(front))
        assert.ok(got.startsWith('Authentication-Results: front.test; dkim=pass'))
        assert.ok(got.endsWith(MESSAGE))
        if (kept === 1) assert.ok(got.includes(`Original-${forged.split('\r\n').slice(1).join('\r\n')}`))
      } finally {
        await server.drain(100)
      }
    }
  })

  it('answers one reply per recipient after DATA, in RCPT order (RFC 2033 §4.2)', async () => {
    const s = setup()
    s.directory.failing.add('carol@example.com')
    const server = await serve(s.handler, s.log)
    try {
      const replies = await lmtpSend(
        server.port,
        ['alice@example.com', 'nobody@example.com', 'sales@example.com', 'carol@example.com'],
        MESSAGE,
      )
      assert.deepEqual(replies, [
        '250 2.0.0 <alice@example.com> delivered',
        '550 5.1.1 <nobody@example.com>: no such user here',
        '250 2.0.0 <sales@example.com> delivered',
        '451 4.4.3 <carol@example.com>: directory unavailable, try again later',
      ])
      assert.equal(await stored(s.store, 'alice', 'INBOX'), MESSAGE)
      assert.deepEqual(await counts(s.store, 'bob'), { INBOX: 1 })
    } finally {
      await server.drain(100)
    }
  })

  it('publishes delivered, bounced and deferred events as it answers', async () => {
    const s = setup()
    s.directory.failing.add('carol@example.com')
    const server = await serve(s.handler, s.log)
    const got = localEvents()
    try {
      await lmtpSend(server.port, ['alice@example.com', 'nobody@example.com', 'carol@example.com'], MESSAGE)
      await waitFor(() => got.length === 3, 'three events')
      const alice = got[0]?.recipients[0]?.account
      assert.deepEqual(got.map(eventSummary), [
        ['delivered', 1, [['alice@example.com', 250, alice, 'INBOX']]],
        ['bounced', 1, [['nobody@example.com', 550, null, null]]],
        ['deferred', 1, [['carol@example.com', 451, null, null]]],
      ])
      assert.deepEqual(
        got.map((m) => [m.messageId, m.item.destination.class, m.nextAttemptAt]),
        Array(3).fill(['<m1@example.net>', 'local', undefined]),
      )
      s.directory.failing.clear()
      got.length = 0
      await lmtpSend(server.port, ['bob@example.com'], MESSAGE)
      await waitFor(() => got.length === 1, 'the delivery')
      assert.equal(got[0]?.type, 'delivered')
    } finally {
      got.stop()
      await server.drain(100)
    }
  })

  it('refuses at RCPT with checkRcpt, and sends 552 per recipient for an oversized message', async () => {
    const s = setup({
      checkRcpt: async (rcpt) => (rcpt.user === 'nobody' ? reply(550, '5.1.1', 'no such user') : null),
      maxMessageBytes: 200,
    })
    const server = await serve(s.handler, s.log)
    try {
      assert.deepEqual(await lmtpSend(server.port, ['nobody@example.com'], MESSAGE), ['550 5.1.1 no such user'])
      const big = `${MESSAGE}${'x'.repeat(300)}\r\n`
      assert.deepEqual(
        await lmtpSend(server.port, ['alice@example.com', 'nobody@example.com', 'bob@example.com'], big),
        ['550 5.1.1 no such user', '552 5.3.4 Message too big', '552 5.3.4 Message too big'],
      )
    } finally {
      await server.drain(100)
    }
  })

  it('speaks LHLO, BDAT, RSET, NOOP, VRFY and QUIT, and refuses unknown commands', async () => {
    const s = setup()
    const server = await serve(s.handler, s.log)
    try {
      await raw(server.port, async (send) => {
        const lhlo = await send('LHLO client\r\n')
        assert.deepEqual(lhlo, [
          '250-lmtp.test',
          '250-PIPELINING',
          '250-8BITMIME',
          '250-SMTPUTF8',
          '250-SIZE 52428800',
          '250-ENHANCEDSTATUSCODES',
          '250 CHUNKING',
        ])
        assert.deepEqual(await send('NOOP\r\n'), ['250 2.0.0 OK'])
        assert.deepEqual(await send('VRFY alice\r\n'), ['252 2.5.2 Cannot VRFY user, but will accept message'])
        assert.deepEqual(await send('MAIL FROM:<>\r\n'), ['250 2.1.0 <> sender ok'])
        assert.deepEqual(await send('RSET\r\n'), ['250 2.0.0 OK'])
        assert.deepEqual(await send('HELP\r\n'), ['502 5.5.1 Command not implemented'])
        await send('MAIL FROM:<a@example.net>\r\n')
        await send('RCPT TO:<alice@example.com>\r\n')
        await send('RCPT TO:<bob@example.com>\r\n')
        const half = Math.floor(MESSAGE.length / 2)
        assert.deepEqual(await send(`BDAT ${half}\r\n${MESSAGE.slice(0, half)}`), [`250 2.0.0 ${half} octets received`])
        const rest = MESSAGE.slice(half)
        assert.deepEqual(await send(`BDAT ${rest.length} LAST\r\n${rest}`, 2), [
          '250 2.0.0 <alice@example.com> delivered',
          '250 2.0.0 <bob@example.com> delivered',
        ])
        assert.deepEqual(await send('QUIT\r\n'), ['221 2.0.0 lmtp.test closing connection'])
      })
      assert.equal(await stored(s.store, 'bob', 'INBOX'), MESSAGE)
    } finally {
      await server.drain(100)
    }
  })

  it('answers 451 for every recipient when delivery throws or returns nothing', async () => {
    for (const deliver of [
      {
        deliver: async () => {
          throw new Error('boom')
        },
      },
      { deliver: async () => new Map() },
    ] as DeliverService[]) {
      const s = setup({ deliver })
      const server = await serve(s.handler, s.log)
      try {
        const replies = await lmtpSend(server.port, ['alice@example.com', 'bob@example.com'], MESSAGE)
        assert.deepEqual(
          replies.map((r) => r.slice(0, 9)),
          ['451 4.3.0', '451 4.3.0'],
        )
      } finally {
        await server.drain(100)
      }
    }
  })

  it('delivers a cross-domain directory alias over LMTP without bouncing to outbound (aliases#25)', async () => {
    const directory = memoryDirectory({
      principals: [{ name: 'me', emails: ['me@second.domain'] }],
      aliases: { 'me@first.domain': ['me@second.domain'] },
      domains: [{ name: 'first.domain' }, { name: 'second.domain' }],
    })
    const store = memoryStore()
    const { log } = logger()
    const deliver = createDeliverService({ directory, store, log })
    const handler = createLmtpHandler({ deliver, me: 'lmtp.test' }) as ProtocolHandler<unknown, unknown>
    const server = await serve(handler, log)
    try {
      const replies = await lmtpSend(server.port, ['me@first.domain'], MESSAGE)
      assert.deepEqual(replies, ['250 2.0.0 <me@first.domain> delivered'])
      assert.equal(await stored(store, 'me', 'INBOX'), MESSAGE)
    } finally {
      await server.drain(100)
    }
  })

  it('every line carries the connection and transaction ids', async () => {
    const source = writerSource()
    const capture = new LogCapture([source])
    const s = setup({}, source.write)
    const server = await serve(s.handler, s.log, () => 'L1' as SessionId)
    try {
      capture.sessionStart('L1')
      capture.txnStart('L1', 1)
      capture.deliveryStart('L1.1')
      await lmtpSend(server.port, ['alice@example.com', 'nobody@example.com'], MESSAGE)
    } finally {
      await server.drain(100)
    }
    capture.stop()
    assert.ok(capture.lines.some((l) => l.includes('"queue_id":"L1.1"') && l.includes('"txn_id":"L1.1"')))
    assertLogIds(capture)
  })
  describe('spools like SMTP past max_in_memory', () => {
    it('a message over the limit goes to the encrypted spool, is stored byte for byte, and the spool file holds no plaintext', async () => {
      const name = path.join(tmp, 'kept')
      const s = setup({ maxInMemory: 4096, spoolDir: tmp })
      const server = await serve(s.handler, s.log)
      const big = `${MESSAGE}${lines(200_000)}`
      try {
        await withOpen(visible(name), async () => {
          assert.deepEqual(await lmtpSend(server.port, ['alice@example.com'], big), [
            '250 2.0.0 <alice@example.com> delivered',
          ])
          const raw = fs.readFileSync(name)
          assert.ok(raw.length >= big.length + 3 * 16, `spool file of ${raw.length} bytes`)
          assert.equal(raw.includes(Buffer.from('Hi there.')), false, 'no plaintext on disk')
          // a message within the limit never opens a spool file
          fs.rmSync(name)
          assert.deepEqual(await lmtpSend(server.port, ['bob@example.com'], MESSAGE), [
            '250 2.0.0 <bob@example.com> delivered',
          ])
          assert.equal(fs.existsSync(name), false)
        })
        assert.equal(await stored(s.store, 'alice', 'INBOX'), big)
        assert.equal(await stored(s.store, 'bob', 'INBOX'), MESSAGE)
      } finally {
        await server.drain(100)
      }
    })

    it('answers 452 4.3.1 per recipient when the spool cannot be written, storing nothing', async () => {
      const s = setup({ maxInMemory: 4096, spoolDir: path.join(tmp, 'missing') })
      const server = await serve(s.handler, s.log)
      try {
        const replies = await lmtpSend(
          server.port,
          ['alice@example.com', 'bob@example.com'],
          `${MESSAGE}${lines(10_000)}`,
        )
        assert.deepEqual(replies, [
          '452 4.3.1 Insufficient system storage, try again later',
          '452 4.3.1 Insufficient system storage, try again later',
        ])
        // nothing reached the store: the account was never created
        await assert.rejects(
          s.store.open('alice' as never),
          (err: unknown) => err instanceof StoreError && err.code === 'STORE_NO_MAILBOX',
        )
        assert.match(s.lines.join('\n'), /message spool failed: ENOENT/)
      } finally {
        await server.drain(100)
      }
    })

    it('releases the spool of a message that will not finish: RSET between BDAT chunks, or a dropped connection', async () => {
      const s = setup({ maxInMemory: 4096, spoolDir: tmp })
      const server = await serve(s.handler, s.log)
      const until = async (socket: net.Socket, re: RegExp) => {
        let text = ''
        socket.on('data', (d: Buffer) => {
          text += d.toString('latin1')
        })
        for (let i = 0; i < 500 && !re.test(text); i++) await new Promise((r) => setTimeout(r, 10))
        assert.match(text, re)
      }
      /** A transaction with a spooled, unfinished chunk (RFC 3030 CHUNKING keeps commands between chunks). */
      const start = async () => {
        const socket = net.connect(server.port, '127.0.0.1')
        await until(socket, /LMTP ready/)
        socket.write('LHLO c\r\nMAIL FROM:<s@example.net>\r\nRCPT TO:<alice@example.com>\r\n')
        await until(socket, /250 2\.1\.5 /)
        const chunk = lines(200_000)
        socket.write(`BDAT ${chunk.length}\r\n${chunk}`)
        await until(socket, /250 2\.0\.0 200000 octets received/)
        await waitFor(() => openSpoolBytes() > 0, 'the spool to open')
        return socket
      }
      try {
        const reset = await start()
        reset.write('RSET\r\n')
        await until(reset, /250 2\.0\.0 OK/)
        reset.write('MAIL FROM:<s@example.net>\r\nRSET\r\nQUIT\r\n')
        await until(reset, /221 /)
        reset.destroy()
        const dropped = await start()
        dropped.destroy()
        await waitFor(() => openSpoolBytes() === 0, 'the spools of unfinished messages to close')
        await assert.rejects(s.store.open('alice' as never), (err: unknown) => err instanceof StoreError)
      } finally {
        await server.drain(100)
      }
    })

    it('stops reading the socket while the spool is behind, then takes the rest and delivers it whole', async () => {
      const g = gated()
      await withOpen(g.open, async () => {
        const s = setup({ maxInMemory: 4096, spoolDir: tmp })
        const server = await serve(s.handler, s.log)
        const socket = net.connect(server.port, '127.0.0.1')
        let text = ''
        socket.on('data', (d: Buffer) => {
          text += d.toString('latin1')
        })
        const until = async (re: RegExp) => {
          for (let i = 0; i < 500 && !re.test(text); i++) await new Promise((r) => setTimeout(r, 10))
          assert.match(text, re)
        }
        try {
          await until(/LMTP ready/)
          socket.write('LHLO c\r\nMAIL FROM:<s@example.net>\r\nRCPT TO:<alice@example.com>\r\nDATA\r\n')
          await until(/354 /)
          // the kernel socket buffers take some MB however slowly the server reads; the rest stays with the client
          const body = lines(32 << 20)
          socket.write(`${body}.\r\n`)
          await new Promise((r) => setTimeout(r, 400))
          const queued = socket.writableLength
          assert.ok(queued > 4 << 20, `client still holds ${queued >> 20} MiB: the server stopped reading`)
          g.release()
          await until(/250 2\.0\.0 <alice@example\.com> delivered/)
          assert.equal(socket.writableLength, 0)
          socket.end()
          assert.equal((await stored(s.store, 'alice', 'INBOX')).length, body.length)
        } finally {
          socket.destroy()
          await server.drain(100)
        }
      })
    })
  })
})
