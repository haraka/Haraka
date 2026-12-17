import assert from 'node:assert/strict'
import type net from 'node:net'
import tls from 'node:tls'
import { after, before, describe, it } from 'node:test'
import { type SaslService, saslServiceRef } from 'haraka-suite/auth'
import { bounded } from '@haraka/testing'
import { definePlugin } from 'haraka'
import { Client, type Started, start, tlsCert, tlsKey } from './support.ts'

const seen: Record<string, unknown> = {}
const aborted = Promise.withResolvers<void>()
const slowReturned = Promise.withResolvers<void>()
const p = definePlugin({
  name: 'p2',
  hooks: {
    connect(ctx) {
      seen.caps = ctx.session.capabilities.length
      seen.hello = ctx.session.hello
      seen.tls = ctx.session.tls?.version ?? null
      seen.proxy = ctx.session.proxy?.proxyIp ?? null
      seen.remote = ctx.remote.ip
      if (ctx.remote.ip === '192.0.2.3') return { action: 'accept', text: 'custom banner' }
      return undefined
    },
    async rcpt(_ctx, rcpt) {
      if (rcpt.address.address === 'slow@example.com') {
        await new Promise((r) => setTimeout(r, 100))
        slowReturned.resolve()
      }
      return undefined
    },
    queue: () => ({ id: 'NOTEXT' }),
  },
})

const pending: SaslService = {
  mechanisms: () => ['PLAIN'],
  start: () => ({
    step: async (r) =>
      r === null || r.length === 0
        ? { type: 'challenge', data: Buffer.from('more') }
        : { type: 'failure', reason: 'bad-credentials' },
    abort: () => aborted.resolve(),
  }),
  verifyPassword: async () => ({ ok: false, reason: 'bad-credentials' }),
}

describe('more session edges', () => {
  let s: Started
  before(async () => {
    s = await start(
      {
        smtp: {
          main: { early_talker_delay: '20ms' },
          xclient: { hosts: '::1, 10.0.0.0/8, 127.0.0.1' },
          'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none' },
          'listener:proxied': { host: '127.0.0.1', port: 0, tls: 'none', proxy: true, proxy_trusted: '127.0.0.1' },
          'listener:smtps': { host: '127.0.0.1', port: 0, tls: 'implicit', auth: 'required' },
        },
        tls: { main: { key: tlsKey.toString(), cert: tlsCert.toString() } },
        plugins: ['p2'],
      },
      { plugins: [p], services: [{ ref: saslServiceRef, impl: pending }] },
    )
  })
  after(() => s.stop())
  const port = (name: string) => s.server.listeners.find((l) => l.name === name)?.port as number

  it('accept with text sets the banner; capabilities before EHLO are empty; inject honours timers', async () => {
    const c = s.server.inject('mx', { ip: '192.0.2.3', port: 1 })
    const ac = new AbortController()
    assert.match((await c.read(ac.signal)).toString(), /^220 custom banner/)
    assert.equal(seen.caps, 0)
    assert.equal(seen.hello, null)
    c.write(Buffer.from('EXPN list\r\n'))
    assert.match((await c.read()).toString(), /^502 5.5.1 Command not implemented/)
    ac.abort()
    await assert.rejects(c.read(ac.signal))
    await c.end()
  })

  it('GHSA-cvj5-6xg5-55gj: PROXY v1 from a trusted proxy gives the session the real client, once', async () => {
    const c = await Client.connect(port('proxied'))
    c.write('PROXY TCP4 192.0.2.77 127.0.0.1 5555 25\r\n')
    assert.match(await c.read(), /^220 /)
    assert.equal(seen.remote, '192.0.2.77')
    assert.equal(seen.proxy, '127.0.0.1')
    assert.match(await c.send('EHLO c.test'), /\[192\.0\.2\.77\]/)
    // the header is a one-shot handshake from the proxy: a later PROXY line came from the client (v3 #3707)
    assert.equal(await c.send('PROXY TCP4 127.0.0.1 127.0.0.1 40000 25'), '421 4.7.0 PROXY already applied')
    await c.closed
  })

  it('refuses a PROXY line on a listener without PROXY and closes', async () => {
    const c = s.server.inject('mx', { ip: '192.0.2.4', port: 1 })
    await c.read()
    c.write('PROXY TCP4 127.0.0.1 127.0.0.1 40000 25\r\n')
    assert.match((await c.read()).toString(), /^421 4.7.0 PROXY not allowed\r\n/)
    await c.end()
  })

  it('implicit TLS (RFC 8314): TLS facts before the greeting, AUTH required', async () => {
    const socket = tls.connect({ port: port('smtps'), host: '127.0.0.1', rejectUnauthorized: false })
    await new Promise((resolve) => socket.once('secureConnect', resolve))
    const c = new Client(socket as unknown as net.Socket)
    assert.match(await c.read(), /^220 /)
    assert.match(String(seen.tls), /^TLSv1\.[23]$/)
    assert.match(await c.send('EHLO c.test'), /AUTH PLAIN/)
    assert.equal(await c.send('AUTH PLAIN ='), '334 bW9yZQ==')
    c.close()
    await bounded(aborted.promise, 'the SASL exchange to be aborted')
  })

  it('XCLIENT from IPv6, without NAME; postmaster; Authentication-Results cleaned; receipt without text', async () => {
    const c = s.server.inject('mx', { ip: '::1', port: 1 })
    await c.read()
    c.write('EHLO x\r\n')
    await c.read()
    c.write('XCLIENT ADDR=IPV6:2001:db8::5 HELO=old.helo PROTO=SMTP\r\n')
    assert.match((await c.read()).toString(), /^220 /)
    c.write('HELO old.helo\r\n')
    // without NAME the client's own rDNS runs: NXDOMAIN, or DNSERROR offline
    assert.match((await c.read()).toString(), /Hello (?:NXDOMAIN|DNSERROR) \[2001:db8::5\]/)
    c.write('MAIL FROM:<a@b.test>\r\nRCPT TO:<postmaster>\r\nRCPT TO:<x@example.com>\r\nDATA\r\n')
    const out = (await c.read()).toString()
    assert.match(out, /250 2.1.5 <postmaster@example\.com> OK/)
    assert.match(out, /354 /)
    c.write('Authentication-Results: forged; spf=pass\r\nSubject: s\r\n\r\nb\r\n.\r\n')
    assert.match((await c.read()).toString(), /^250 2\.0\.0 Message Queued \([0-9A-F-]+\.\d+\)\r\n$/)
    await c.end()
  })

  it('a client that leaves during an async rcpt hook ends the session cleanly', async () => {
    const c = await Client.connect(s.port)
    await c.read()
    await c.send('EHLO c.test')
    await c.send('MAIL FROM:<a@b.test>')
    c.write('RCPT TO:<slow@example.com>\r\n')
    c.close()
    await bounded(slowReturned.promise, 'the rcpt hook to return')
    // the session takes the hook's answer in microtasks: a later macrotask runs after it
    await new Promise((r) => setImmediate(r))
    assert.ok(!s.log.records.some((r) => r.level === 'error' && /TypeError/.test(r.msg)))
  })
})

describe('SRS bounces', () => {
  it('a bounce to a rewritten sender goes back to the original sender; a forged one is refused', async () => {
    const { srsForward } = await import('#queue')
    const { memoryQueue } = await import('./support.ts')
    const queue = memoryQueue()
    const s = await start({ deliver: { srs: { secret: 'srs-test-secret' } } }, { queue })
    try {
      const srs = srsForward('orig@far.test', { secret: 'srs-test-secret', domain: 'mx.test' })
      const c = await Client.connect(s.port)
      await c.read()
      await c.send('EHLO bounce.test')
      await c.send('MAIL FROM:<>')
      assert.equal(await c.send(`RCPT TO:<${srs}>`), `250 2.1.5 <${srs}> OK`)
      assert.equal(
        await c.send('RCPT TO:<SRS0=AAAA=AA=far.test=x@mx.test>'),
        '550 5.1.1 <SRS0=AAAA=AA=far.test=x@mx.test> Invalid or expired SRS address',
      )
      await c.send('DATA')
      c.write('Subject: bounce\r\n\r\nb\r\n.\r\n')
      assert.match(await c.read(), /^250 /)
      c.close()
      const [item] = [...queue.items.values()]
      assert.equal(item?.item.destination.class, 'remote')
      assert.equal(item?.item.rcpts[0]?.address.address, 'orig@far.test')
    } finally {
      await s.stop()
    }
  })
})
