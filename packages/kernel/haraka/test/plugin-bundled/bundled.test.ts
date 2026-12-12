import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import type { AnyPluginDefinition } from '#core'
import { createServer, type Server } from 'haraka'
import { Client, recordSink } from '../support.ts'
import { lagMeter, statusCommand, toobusyPlugin, valueFile } from '../../src/plugin-bundled/index.ts'

/** Each case boots the real server from a config dir whose config/plugins names the plugin as v3 did. */
let root: string
const cfg = () => path.join(root, 'config')

async function serve(plugins: string[], files: Record<string, string> = {}, byValue: AnyPluginDefinition[] = []) {
  fs.writeFileSync(path.join(cfg(), 'plugins'), `${plugins.join('\n')}\n`)
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(cfg(), f), text)
  const log = recordSink()
  const server: Server = await createServer({
    config: { dir: cfg(), watch: false },
    plugins: byValue,
    log: { sinks: [log], level: 'info' },
  })
  const listeners = await server.listen()
  return { port: listeners[0]?.info.port ?? 0, server, log, stop: () => server.close() }
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-x-parity-bundled-'))
  fs.mkdirSync(cfg())
  fs.writeFileSync(path.join(cfg(), 'me'), 'mx.test\n')
  fs.writeFileSync(path.join(cfg(), 'http.ini'), '[main]\nenabled=false\n')
  fs.writeFileSync(
    path.join(cfg(), 'smtp.ini'),
    '[main]\nnodes=0\nhost_list=test.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
  )
})
after(() => fs.rmSync(root, { recursive: true, force: true }))

describe('toobusy', () => {
  it('refuses connections with 421 while the event loop lags past toobusy.maxlag', async () => {
    // the measured lag is the test's: a loaded host's own lag cannot refuse the calm connection
    let lag = 0
    const toobusy = toobusyPlugin(() => ({ lag: () => lag, stop: () => undefined }))
    const s = await serve(['toobusy'], { 'toobusy.maxlag': '20\n' }, [toobusy])
    try {
      const calm = await Client.connect(s.port)
      assert.match(await calm.read(), /^220 /)
      calm.close()
      lag = 21
      for (let i = 0; i < 2; i++) {
        const busy = await Client.connect(s.port)
        assert.equal(await busy.read(), '421 Too busy; please try again later')
        await busy.closed
      }
      assert.equal(s.log.text().match(/deferring connections: lag=\d+ max=20/g)?.length, 1)
    } finally {
      await s.stop()
    }
  })

  /** A meter whose clock reads each tick `lateBy` ms after its schedule; resolves with the lag after `ticks` ticks. */
  const lagAfter = (lateBy: number, ticks: number) =>
    new Promise<number>((resolve) => {
      let calls = 0
      const meter = lagMeter(5, () => {
        // the meter updates its lag after reading the clock; the resolved promise reads it after this tick
        if (calls === ticks) {
          resolve(Promise.resolve().then(() => meter.lag()))
          meter.stop()
        }
        return calls++ * (5 + lateBy)
      })
    })

  it('measures timers that fire on schedule as no lag, and late ones dampened by 1/3', async () => {
    const real = lagMeter()
    assert.equal(real.lag(), 0)
    real.stop()
    assert.equal(await lagAfter(0, 4), 0)
    assert.equal(await lagAfter(30, 1), 10)
    assert.ok(Math.abs((await lagAfter(30, 3)) - 30 * (1 - (2 / 3) ** 3)) < 1e-9)
  })
})

describe('status', () => {
  it('answers STATUS QUEUE and POOL commands from a local client', async () => {
    // relayed, so the mail waits in the queue for outbound (none runs here) for STATUS QUEUE to list
    fs.mkdirSync(path.join(root, 'plugins'), { recursive: true })
    fs.writeFileSync(
      path.join(root, 'plugins', 'relay_me.js'),
      'exports.hook_connect = (next, connection) => { connection.relaying = true; next() }\n',
    )
    const s = await serve(['relay_me', 'status'])
    try {
      const c = await Client.connect(s.port)
      await c.read()
      assert.match(await c.send('EHLO local.test'), /\n250 STATUS$/)
      await c.send('MAIL FROM:<a@test.com>')
      await c.send('RCPT TO:<b@test.com>')
      await c.send('DATA')
      c.write('Subject: s\r\n\r\nqueued for status\r\n.\r\n')
      assert.match(await c.read(), /^250 /)
      const list = await c.send('STATUS QUEUE LIST')
      const items = JSON.parse(list.slice(4)) as { file: string; from: string; to: string[]; domain: string }[]
      assert.equal(items.length, 1)
      assert.deepEqual([items[0]?.from, items[0]?.to, items[0]?.domain], ['<a@test.com>', ['<b@test.com>'], 'test.com'])
      const stats = JSON.parse((await c.send('STATUS QUEUE STATS')).slice(4))
      assert.equal(stats.items, 1)
      assert.equal(await c.send('STATUS POOL LIST'), '211 {}')
      const id = items[0]?.file as string
      assert.equal(await c.send(`STATUS QUEUE PUSH ${id}`), '211 "OK"')
      assert.equal(await c.send(`STATUS QUEUE DISCARD ${id}`), '211 "OK"')
      assert.equal(await c.send(`STATUS QUEUE DISCARD ${id}`), '550 5.7.1 invalid queue file')
      assert.equal(await c.send('STATUS QUEUE PUSH nope'), '550 5.7.1 invalid queue file')
      assert.equal(await c.send('STATUS QUEUE FROB'), '550 5.7.1 unknown QUEUE command')
      assert.equal(await c.send('STATUS NOPE'), '550 5.7.1 unknown STATUS command')
      assert.equal(await c.send('XUNKNOWN'), '500 5.5.1 Unrecognized command')
      c.close()
    } finally {
      await s.stop()
    }
  })

  it('refuses STATUS to a client that is not on this host', async () => {
    const s = await serve(['status'], { 'xclient.hosts': '127.0.0.1\n' })
    try {
      const c = await Client.connect(s.port)
      await c.read()
      await c.send('EHLO proxy.test')
      await c.send('XCLIENT ADDR=192.0.2.7')
      assert.doesNotMatch(await c.send('EHLO far.test'), /\n250[- ]STATUS/)
      assert.equal(await c.send('STATUS QUEUE LIST'), '550 5.7.1 STATUS not allowed remotely')
      c.close()
    } finally {
      fs.rmSync(path.join(cfg(), 'xclient.hosts'))
      await s.stop()
    }
  })

  it('GHSA-gfj2-rhq9-g3r7, GHSA-vrcq-84rr-9hg3: refuses STATUS when a remote XCLIENT peer claims 127.0.0.1, or after any remote hop', async () => {
    const s = await serve(['status'], { 'xclient.hosts': '198.51.100.1\n192.0.2.7\n127.0.0.1\n' })
    try {
      // Remote XCLIENT relay (198.51.100.1) claiming local client 127.0.0.1
      const remote = s.server.inject('mx', { ip: '198.51.100.1', port: 40000 })
      const readText = async (conn: typeof remote) =>
        Buffer.from(await conn.read())
          .toString('utf8')
          .trim()
      await readText(remote)
      remote.write('EHLO relay.example\r\n')
      await readText(remote)
      remote.write('XCLIENT ADDR=127.0.0.1\r\n')
      assert.match(await readText(remote), /^220 /)
      remote.write('EHLO claimed-local.test\r\n')
      assert.doesNotMatch(await readText(remote), /\n250[- ]STATUS/)
      remote.write('STATUS QUEUE LIST\r\n')
      assert.equal(await readText(remote), '550 5.7.1 STATUS not allowed remotely')
      // GHSA-6v9h-wrxr-mxvm: v4 has no INTERNALCMD
      remote.write('INTERNALCMD performShutdown\r\n')
      assert.equal(await readText(remote), '500 5.5.1 Unrecognized command')
      await remote.end()

      // Local peer (127.0.0.1) -> remote hop -> back to 127.0.0.1: sticky-false
      const sticky = s.server.inject('mx', { ip: '127.0.0.1', port: 40001 })
      await readText(sticky)
      sticky.write('EHLO proxy.local\r\n')
      await readText(sticky)
      sticky.write('XCLIENT ADDR=192.0.2.7\r\n')
      await readText(sticky)
      sticky.write('XCLIENT ADDR=127.0.0.1\r\n')
      assert.match(await readText(sticky), /^220 /)
      sticky.write('EHLO back-local.test\r\n')
      assert.doesNotMatch(await readText(sticky), /\n250[- ]STATUS/)
      sticky.write('STATUS QUEUE LIST\r\n')
      assert.equal(await readText(sticky), '550 5.7.1 STATUS not allowed remotely')
      await sticky.end()
    } finally {
      fs.rmSync(path.join(cfg(), 'xclient.hosts'))
      await s.stop()
    }
  })

  it('GHSA-p6r2-mcj6-x237: rejects path traversal ids in QUEUE DISCARD and QUEUE PUSH before touching the queue store', async () => {
    let called = false
    const fakeQueue = {
      remove: async () => {
        called = true
        return true
      },
      get: async () => {
        called = true
        return null
      },
    } as never
    for (const bad of ['../etc/passwd', '..', '.', 'a/b', 'a\\b', '']) {
      assert.deepEqual(await statusCommand(fakeQueue, `QUEUE DISCARD ${bad}`), { error: 'invalid queue file' })
      assert.deepEqual(await statusCommand(fakeQueue, `QUEUE PUSH ${bad}`), { error: 'invalid queue file' })
    }
    assert.equal(called, false)
  })

  it('statusCommand without a queue store says so', async () => {
    assert.deepEqual(await statusCommand(undefined, 'QUEUE LIST'), { error: 'no queue store' })
  })
})

describe('v3 plugins whose job is built in', () => {
  it('boot from an unchanged config/plugins and log where the feature lives', async () => {
    const s = await serve(['tls', 'xclient', 'reseed_rng', 'profile'], { 'xclient.hosts': '127.0.0.1\n' })
    try {
      for (const name of ['tls', 'xclient', 'reseed_rng', 'profile'])
        assert.match(s.log.text(), new RegExp(`^${name}: `, 'm'))
      const c = await Client.connect(s.port)
      await c.read()
      await c.send('EHLO proxy.test')
      assert.match(await c.send('XCLIENT ADDR=192.0.2.7 NAME=client.example'), /^220 /)
      c.close()
    } finally {
      await s.stop()
    }
  })
})

describe('v3 plugins that talk to a downstream SMTP host', () => {
  const names = ['auth/auth_proxy', 'auth/auth_bridge', 'queue/smtp_forward', 'queue/smtp_proxy']

  it('boot as the native ports from an unchanged config/plugins', async () => {
    for (const name of names) await (await serve([name])).stop()
  })

  it('no other spelling of a name loads a v3 copy', async () => {
    // v3.4.2's files need its tls_socket, which v4 does not ship; a misspelt name found them in haraka/plugins
    for (const name of names) {
      const [dir, base] = name.split('/')
      for (const spelling of [`${dir}/./${base}`, `./${name}`, `${dir}//${base}`]) {
        fs.writeFileSync(path.join(cfg(), 'plugins'), `${spelling}\n`)
        await assert.rejects(
          createServer({ config: { dir: cfg(), watch: false }, log: { sinks: [recordSink()] } }),
          (e: { code?: string }) => e.code === 'PLUGIN_NOT_FOUND',
          spelling,
        )
      }
    }
  })
})

describe('valueFile', () => {
  it('reads a v3 single-value file as a number, with a default when absent', () => {
    const v = valueFile(70)['~standard'].validate
    assert.deepEqual(v(null), { value: 70 })
    assert.deepEqual(v(undefined), { value: 70 })
    assert.deepEqual(v(''), { value: 70 })
    assert.deepEqual(v('15'), { value: 15 })
    assert.deepEqual(v('fast'), { issues: [{ message: 'expected a number, got fast' }] })
  })
})
