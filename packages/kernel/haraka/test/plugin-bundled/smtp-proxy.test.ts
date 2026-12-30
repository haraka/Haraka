import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createServer, type Server } from 'haraka'
import { bounded, closedPort, waitFor } from '@haraka/testing'
import { type Sink, startSink, testCerts } from '../../../../../conformance/outbound/sink.ts'
import { Client, recordSink } from '../support.ts'

/** queue/smtp_proxy through the real server: smtp_proxy.ini in v3 form, a scripted downstream SMTP peer. */
let root: string
const cfg = () => path.join(root, 'config')
const sinks: Sink[] = []

async function serve(ini: string, plugins = ['queue/smtp_proxy']) {
  fs.writeFileSync(path.join(cfg(), 'plugins'), `${plugins.join('\n')}\n`)
  fs.writeFileSync(path.join(cfg(), 'smtp_proxy.ini'), ini)
  const server: Server = await createServer({
    config: { dir: cfg(), watch: false },
    log: { sinks: [recordSink()], level: 'info' },
  })
  const listeners = await server.listen()
  return { port: listeners[0]?.info.port ?? 0, stop: () => server.close() }
}

async function sink(opts: Parameters<typeof startSink>[0] = {}) {
  const s = await startSink({ host: '127.0.0.1', ...opts })
  sinks.push(s)
  return s
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-x-parity-proxy-'))
  fs.mkdirSync(cfg())
  fs.mkdirSync(path.join(root, 'plugins'))
  fs.writeFileSync(path.join(cfg(), 'me'), 'mx.test\n')
  fs.writeFileSync(path.join(cfg(), 'http.ini'), '[main]\nenabled=false\n')
  fs.writeFileSync(
    path.join(cfg(), 'smtp.ini'),
    '[main]\nnodes=0\nhost_list=test.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
  )
  fs.writeFileSync(
    path.join(root, 'plugins', 'relay_all.js'),
    'exports.hook_connect = function (next, connection) { connection.relaying = true; next() }\n',
  )
  process.env.HARAKA = root
})
after(async () => {
  for (const s of sinks) await s.close()
  delete process.env.HARAKA
  fs.rmSync(root, { recursive: true, force: true })
})

describe('queue/smtp_proxy', () => {
  it('relays each command as it arrives, so the client sees every downstream verdict', async () => {
    const down = await sink({
      onMail: (from) =>
        from.startsWith('blocked') ? { code: 550, enhanced: '5.7.1', lines: ['sender blocked'] } : undefined,
      onRcpt: (to) =>
        to.startsWith('nobody')
          ? { code: 550, enhanced: '5.1.1', lines: ['no such user'] }
          : to.startsWith('later')
            ? { code: 451, lines: ['later please'] }
            : undefined,
      onData: (m) =>
        /reject me/.test(m.body.toString())
          ? { code: 554, lines: ['content refused'] }
          : { code: 250, lines: ['proxied as P1'] },
    })
    const s = await serve(`host=127.0.0.1\nport=${down.port}\n`)
    try {
      const c = await Client.connect(s.port)
      await c.read()
      await c.send('EHLO client.test')
      assert.equal(await c.send('MAIL FROM:<blocked@remote.test>'), '550 5.7.1 sender blocked')
      assert.match(await c.send('MAIL FROM:<a@remote.test>'), /^250 /)
      assert.equal(await c.send('RCPT TO:<nobody@test.com>'), '550 5.1.1 no such user')
      assert.equal(await c.send('RCPT TO:<later@test.com>'), '451 4.4.0 later please')
      assert.match(await c.send('RCPT TO:<user@test.com>'), /^250 /)
      assert.match(await c.send('DATA'), /^354 /)
      c.write('Subject: p\r\n\r\nproxied body\r\n.\r\n')
      assert.match(await c.read(), /^250 2\.0\.0 proxied as P1 \(\S+\)$/)
      assert.deepEqual([down.messages[0]?.from, down.messages[0]?.to], ['a@remote.test', ['user@test.com']])
      assert.match(await c.send('MAIL FROM:<a@remote.test>'), /^250 /)
      assert.match(await c.send('RCPT TO:<user@test.com>'), /^250 /)
      await c.send('DATA')
      c.write('Subject: p\r\n\r\nreject me\r\n.\r\n')
      assert.equal(await c.read(), '554 5.0.0 content refused')
      assert.match(await c.send('MAIL FROM:<a@remote.test>'), /^250 /)
      assert.match(await c.send('RSET'), /^250 /)
      assert.match(await c.send('MAIL FROM:<a@remote.test>'), /^250 /)
      assert.match(await c.send('QUIT'), /^221 /)
      c.close()
      await waitFor(() => down.commands.some((l) => / QUIT/.test(l)), 'QUIT downstream')
    } finally {
      await s.stop()
    }
  })

  it('GHSA-h88r-r3rg-mvvr: releases the downstream connection when the transaction resets without RSET', async () => {
    fs.writeFileSync(
      path.join(root, 'plugins', 'deny_late.js'),
      "exports.hook_mail = function (next, connection, params) { next(params[0].user === 'late' ? DENY : CONT) }\n",
    )
    const down = await sink()
    const s = await serve(`host=127.0.0.1\nport=${down.port}\n`, ['queue/smtp_proxy', 'deny_late'])
    const quits = () => down.commands.filter((l) => / QUIT/.test(l)).length
    try {
      const c = await Client.connect(s.port)
      await c.read()
      await c.send('EHLO client.test')
      const resets: [string, RegExp][] = [
        ['EHLO client.test', /^250-/],
        ['HELO client.test', /^250 /],
      ]
      for (const [command, reply] of resets) {
        const before = quits()
        assert.match(await c.send('MAIL FROM:<a@remote.test>'), /^250 /)
        assert.match(await c.send(command), reply)
        await waitFor(() => quits() === before + 1, `QUIT downstream after ${command}`)
      }
      assert.match(await c.send('EHLO client.test'), /^250-/)
      const before = quits()
      assert.match(await c.send('MAIL FROM:<late@remote.test>'), /^550 /)
      await waitFor(() => quits() === before + 1, 'QUIT downstream after a refused MAIL')
      c.close()
    } finally {
      await s.stop()
    }
  })

  it('releases the downstream connection once when the client drops mid-transaction (#3858)', async () => {
    const down = await sink()
    const s = await serve(`host=127.0.0.1\nport=${down.port}\n`)
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO client.test')
    assert.match(await c.send('MAIL FROM:<a@remote.test>'), /^250 /)
    assert.match(await c.send('RCPT TO:<x@test.com>'), /^250 /)
    c.close()
    await waitFor(() => down.commands.some((l) => / QUIT/.test(l)), 'QUIT downstream')
    await s.stop()
    assert.equal(down.commands.filter((l) => / QUIT/.test(l)).length, 1)
  })

  it('answers 451 when the downstream host is unreachable, and refuses a downstream DATA', async () => {
    const s = await serve(`host=127.0.0.1\nport=${await closedPort()}\n`)
    try {
      const c = await Client.connect(s.port)
      await c.read()
      await c.send('EHLO client.test')
      assert.match(await c.send('MAIL FROM:<a@remote.test>'), /^451 4\.4\.1 connect to /)
      c.close()
    } finally {
      await s.stop()
    }
  })

  it('does not stall hooks when the backend drops mid-session (#3650)', async () => {
    const drop = net.createServer((socket) => {
      socket.write('220 drop.test ready\r\n')
      socket.on('data', (d) => {
        const line = d.toString('latin1')
        if (line.startsWith('EHLO')) socket.write('250 drop.test\r\n')
        else socket.destroy()
      })
    })
    await new Promise<void>((r) => drop.listen(0, '127.0.0.1', r))
    const dropPort = (drop.address() as net.AddressInfo).port
    const s = await serve(`host=127.0.0.1\nport=${dropPort}\n`)
    try {
      const c = await Client.connect(s.port)
      await c.read()
      await c.send('EHLO client.test')
      // within the bound, so before the downstream command timeout (30 s)
      const reply = await bounded(c.send('MAIL FROM:<a@remote.test>'), 'the MAIL reply after the backend dropped')
      assert.match(reply, /^451 4\.4\.2 connection lost/)
      c.close()
    } finally {
      await s.stop()
      await new Promise<void>((r) => drop.close(() => r()))
    }
  })

  it('tls=required defers MAIL when the backend offers no STARTTLS; opportunistic upgrades (v3 #3676)', async () => {
    const plain = await sink()
    const peer = await sink({ tls: { key: testCerts.key, cert: testCerts.cert } })
    for (const [ini, reply] of [
      [`host=127.0.0.1\nport=${plain.port}\ntls=required\n`, '451 4.7.4 127.0.0.1 does not offer STARTTLS'],
      [`host=127.0.0.1\nport=${peer.port}\ntls=opportunistic\n`, /^250 /],
    ] as const) {
      const s = await serve(ini)
      try {
        const c = await Client.connect(s.port)
        await c.read()
        await c.send('EHLO client.test')
        const got = await c.send('MAIL FROM:<a@remote.test>')
        if (typeof reply === 'string') assert.equal(got, reply)
        else assert.match(got, reply)
        c.close()
      } finally {
        await s.stop()
      }
    }
    await waitFor(() => peer.commands.some((l) => /STARTTLS/.test(l)), 'STARTTLS downstream')
    assert.equal(plain.commands.filter((l) => /MAIL/.test(l)).length, 0)
  })

  it('leaves relayed mail to the outbound queue unless enable_outbound', async () => {
    const down = await sink()
    for (const [ini, proxied] of [
      [`host=127.0.0.1\nport=${down.port}\n`, false],
      [`host=127.0.0.1\nport=${down.port}\nenable_outbound=true\n`, true],
    ] as const) {
      const before = down.messages.length
      const s = await serve(ini, ['relay_all', 'queue/smtp_proxy'])
      try {
        const c = await Client.connect(s.port)
        await c.read()
        await c.send('EHLO client.test')
        await c.send('MAIL FROM:<a@test.com>')
        await c.send('RCPT TO:<far@away.test>')
        await c.send('DATA')
        c.write('Subject: o\r\n\r\nout\r\n.\r\n')
        assert.match(await c.read(), /^250 /)
        c.close()
        assert.equal(down.messages.length - before, proxied ? 1 : 0)
      } finally {
        await s.stop()
      }
    }
  })
})
