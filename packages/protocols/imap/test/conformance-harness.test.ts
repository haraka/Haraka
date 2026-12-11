import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import type { AccountId } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import {
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
} from 'haraka-suite/store'
import { RawImap } from '../../../../conformance/clients/imap-raw.ts'
import { lmtpSend } from '../../../../conformance/clients/lmtp.ts'
import { startLmtp } from '../../../../conformance/imap/lmtp.ts'
import { main, whileBusy } from '../../../../conformance/imap/server.ts'
import { main as verifyMain } from '../../../../conformance/imap/verify.ts'
import { textLogger } from '../../../../conformance/smtp/log.ts'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imap-conf-server-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

async function start(args: string[]) {
  let ready = ''
  const close = await main(['--port', '0', '--lmtp-port', '0', ...args], { write: (c: string) => (ready += c) })
  return { close, ...(JSON.parse(ready) as { imapPort: number; lmtpPort: number }) }
}

/** an LMTP dialogue line by line: each send resolves with the complete (possibly multi-line) reply */
async function lmtpDialogue(port: number) {
  const socket = net.connect(port, '127.0.0.1')
  let buf = ''
  const replies: string[] = []
  let wake: (() => void) | null = null
  socket.setEncoding('latin1')
  socket.on('data', (d: string) => {
    buf += d
    for (
      let m = buf.match(/^(?:\d{3}-[^\r]*\r\n)*\d{3} [^\r]*\r\n/);
      m;
      m = buf.match(/^(?:\d{3}-[^\r]*\r\n)*\d{3} [^\r]*\r\n/)
    ) {
      replies.push(m[0].trimEnd())
      buf = buf.slice(m[0].length)
      wake?.()
    }
  })
  const reply = async () => {
    while (!replies.length) await new Promise<void>((r) => (wake = r))
    return replies.shift() as string
  }
  const closed = new Promise((r) => socket.once('close', r))
  await reply()
  return {
    send: async (line: string) => {
      socket.write(`${line}\r\n`)
      return reply()
    },
    reply,
    raw: (text: string) => socket.write(text, 'latin1'),
    closed,
  }
}

async function imap(port: number, user = 'alice', pass = 'a') {
  const s = new RawImap(port)
  await s.greeting
  assert.match((await s.run(`LOGIN ${user} ${pass}`)).at(-1) as string, / OK /)
  return s
}

describe('conformance/imap/server.ts', () => {
  test('memory store: LMTP delivers into INBOX, IMAP reads it, the log file gets the lines', async () => {
    const log = path.join(tmp, 'memory.log')
    const srv = await start(['--store', 'memory', '--log', log, '--users', 'alice:a,bob:b,nopass'])
    try {
      const replies = await lmtpSend(
        srv.lmtpPort,
        ['alice@example.org', 'nobody@example.org', 'bob@example.org'],
        'Subject: one\r\n\r\n.dot\r\n',
      )
      assert.equal(replies.length, 3)
      assert.match(replies[0] as string, /^550 /)
      assert.match(replies[1] as string, /^250 2\.0\.0 alice delivered uid=1$/)
      assert.match(replies[2] as string, /^250 2\.0\.0 bob delivered uid=1$/)
      const s = await imap(srv.imapPort)
      assert.ok((await s.run('SELECT INBOX')).includes('* 1 EXISTS'))
      const body = (await s.run('FETCH 1 BODY.PEEK[TEXT]')).join('\n')
      assert.match(body, /\r\n\.dot\r\n/, 'dot-stuffing is undone')
      s.close()
    } finally {
      await srv.close()
    }
    const text = fs.readFileSync(log, 'utf8')
    assert.match(text, /\[boot\] \[imap\] listening/)
  })

  test('sqlite store persists across restarts and passes verify', async () => {
    const data = path.join(tmp, 'sqlite')
    let srv = await start(['--store', 'sqlite', '--data', data])
    await lmtpSend(srv.lmtpPort, ['imaptest@example.org'], 'Subject: kept\r\n\r\nbody\r\n')
    await srv.close()
    srv = await start(['--store', 'sqlite', '--data', data])
    try {
      const s = await imap(srv.imapPort, 'imaptest', 'pass')
      assert.ok((await s.run('EXAMINE INBOX')).includes('* 1 EXISTS'))
      s.close()
    } finally {
      await srv.close()
    }
    let out = ''
    assert.equal(await verifyMain(['--data', data], { write: (c: string) => (out += c) }), 0)
    assert.match(out, /"ok":true/)
  })

  test('serves BODY search through the FTS5 index (--search)', async () => {
    for (const [store, search] of [
      ['memory', 'fts5-inline'],
      ['sqlite', 'fts5'],
    ] as const) {
      const srv = await start(['--store', store, '--search', search])
      try {
        await lmtpSend(srv.lmtpPort, ['alice@example.org'], 'Subject: one\r\n\r\nzebracorn tracks\r\n')
        await lmtpSend(srv.lmtpPort, ['alice@example.org'], 'Subject: two\r\n\r\nnothing here\r\n')
        const s = await imap(srv.imapPort, 'alice', 'a')
        await s.run('SELECT INBOX')
        assert.equal((await s.run('SEARCH BODY zebracorn'))[0], '* SEARCH 1')
        assert.equal((await s.run('SEARCH TEXT HERE'))[0], '* SEARCH 2')
        s.close()
      } finally {
        await srv.close()
      }
    }
  })

  test('verify fails on a damaged store and needs --data', async () => {
    const data = path.join(tmp, 'damaged')
    const srv = await start(['--store', 'sqlite', '--data', data])
    await lmtpSend(srv.lmtpPort, ['alice@example.org'], 'Subject: gone\r\n\r\nbody\r\n')
    await srv.close()
    fs.rmSync(path.join(data, 'blobs'), { recursive: true })
    fs.mkdirSync(path.join(data, 'blobs'))
    let out = ''
    assert.equal(await verifyMain(['--data', data], { write: (c: string) => (out += c) }), 1)
    assert.match(out, /blob-missing/)
    await assert.rejects(verifyMain([]), /--data/)
  })

  test('sqlite without --data uses a fresh temporary directory and removes it on close', async () => {
    const mine = () => new Set(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('haraka-imap-scratch-')))
    const before = mine()
    const srv = await start(['--store', 'sqlite'])
    assert.equal([...mine()].filter((f) => !before.has(f)).length, 1)
    await srv.close()
    assert.deepEqual(
      [...mine()].filter((f) => !before.has(f)),
      [],
    )
  })

  test('LMTP: LHLO, RSET, unknown verbs, DATA without recipients, QUIT', async () => {
    const srv = await start(['--store', 'memory'])
    try {
      const c = await lmtpDialogue(srv.lmtpPort)
      assert.equal(await c.send('LHLO me'), '250-localhost\r\n250-PIPELINING\r\n250 8BITMIME')
      assert.match(await c.send('MAIL FROM:<a@b>'), /^250 /)
      assert.match(await c.send('RCPT TO:<alice@example.org>'), /^250 /)
      assert.match(await c.send('RSET'), /^250 /)
      assert.match(await c.send('DATA'), /^503 5\.5\.1 no recipients/, 'RSET dropped the recipient')
      assert.match(await c.send('RCPT TO:bare'), /^550 /)
      assert.match(await c.send('VRFY alice'), /^500 /)
      assert.match(await c.send('RCPT TO:<diffa@example.org>'), /^250 /)
      assert.match(await c.send('DATA'), /^354 /)
      c.raw('Subject: split\r\n\r\n')
      c.raw('..lead\nbare\r\n.\r\n')
      assert.match(await c.reply(), /^250 2\.0\.0 diffa delivered uid=1$/)
      assert.match(await c.send('DATA'), /^503 /, 'recipients reset after delivery')
      assert.match(await c.send('QUIT'), /^221 /)
      await c.closed
      const reset = net.connect(srv.lmtpPort, '127.0.0.1')
      await new Promise((r) => reset.once('data', r))
      reset.resetAndDestroy()
      const s = await imap(srv.imapPort, 'diffa', 'pass')
      await s.run('SELECT INBOX')
      assert.match((await s.run('FETCH 1 BODY.PEEK[TEXT]')).join('\n'), /\r\n\.lead\r\nbare\r\n/)
      s.close()
    } finally {
      await srv.close()
    }
  })

  test('LMTP: a failed delivery is a 451 per recipient and a warning', async () => {
    const lines: string[] = []
    const store = createStoreService({
      driver: createMemoryDriver(),
      blobs: createMemoryBlobStore(),
      notifier: createInProcessNotifier(),
      indexer: messageIndexer,
      defaultMailboxes: [{ name: 'Archive', specialUse: [] }],
    })
    const server = await startLmtp(
      0,
      store,
      (rcpt) => rcpt.split('@')[0] as AccountId,
      textLogger((l) => lines.push(l), { scope: 'boot' }, 'info'),
    )
    try {
      const port = (server.address() as net.AddressInfo).port
      assert.deepEqual(await lmtpSend(port, ['noinbox@example.org'], 'Subject: x\r\n\r\nx\r\n'), [
        '451 4.3.0 noinbox temporary failure',
      ])
      assert.ok(lines.some((l) => /\[boot\].*lmtp delivery failed: no INBOX/.test(l)))
    } finally {
      await new Promise((r) => server.close(r))
      await store.close()
    }
  })

  test('LMTP: a busy port is a listen error', async () => {
    const busy = net.createServer()
    await new Promise<void>((r) => busy.listen(0, '127.0.0.1', r))
    const port = (busy.address() as net.AddressInfo).port
    const store = createStoreService({
      driver: createMemoryDriver(),
      blobs: createMemoryBlobStore(),
      notifier: createInProcessNotifier(),
      indexer: messageIndexer,
    })
    try {
      await assert.rejects(
        startLmtp(
          port,
          store,
          () => null,
          textLogger(() => {}, { scope: 'boot' }, 'info'),
        ),
        /EADDRINUSE/,
      )
    } finally {
      busy.close()
      await store.close()
    }
  })

  test('whileBusy retries EADDRINUSE only, and gives up', async () => {
    const busy = Object.assign(new Error('busy'), { code: 'EADDRINUSE' })
    let calls = 0
    assert.equal(await whileBusy(async () => (++calls < 3 ? Promise.reject(busy) : calls), 5, 1), 3)
    await assert.rejects(
      whileBusy(() => Promise.reject(busy), 2, 1),
      /busy/,
    )
    calls = 0
    await assert.rejects(
      whileBusy(() => {
        calls++
        return Promise.reject(new Error('other'))
      }),
      /other/,
    )
    assert.equal(calls, 1)
  })
})
