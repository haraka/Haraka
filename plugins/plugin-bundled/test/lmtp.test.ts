import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createServer, type Server } from 'haraka'
import { waitFor } from '@haraka/testing'
import { type Sink, startSink } from '../../../conformance/outbound/sink.ts'
import { Client, recordSink } from '../../../packages/kernel/haraka/test/support.ts'
import { lmtpPlugin, lmtpSchema } from '../src/index.ts'

/** queue/lmtp through the real server with the outbound service: lmtp.ini routes, LMTP peers. */
let root: string
const cfg = () => path.join(root, 'config')
const sinks: Sink[] = []

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-x-parity-lmtp-'))
  fs.mkdirSync(cfg())
  fs.mkdirSync(path.join(root, 'plugins'))
  fs.writeFileSync(path.join(cfg(), 'me'), 'mx.test\n')
  fs.writeFileSync(path.join(cfg(), 'http.ini'), '[main]\nenabled=false\n')
  fs.writeFileSync(path.join(cfg(), 'services'), 'smtp\noutbound\n')
  fs.writeFileSync(
    path.join(cfg(), 'smtp.ini'),
    '[main]\nnodes=0\nhost_list=test.com,other.test\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
  )
  fs.writeFileSync(
    path.join(root, 'plugins', 'wants_other.js'),
    "exports.hook_data = function (next, connection) { connection.transaction.notes.set('queue.wants', 'qmail-queue'); next() }\n",
  )
  process.env.HARAKA = root
})
after(async () => {
  for (const s of sinks) await s.close()
  delete process.env.HARAKA
  fs.rmSync(root, { recursive: true, force: true })
})

async function send(port: number, to: string[]): Promise<string> {
  const c = await Client.connect(port)
  await c.read()
  await c.send('EHLO client.test')
  await c.send('MAIL FROM:<a@remote.test>')
  for (const t of to) await c.send(`RCPT TO:<${t}>`)
  await c.send('DATA')
  c.write('Subject: l\r\n\r\nto the store\r\n.\r\n')
  const r = await c.read()
  c.close()
  return r
}

describe('queue/lmtp', () => {
  it('delivers each recipient to its lmtp.ini target over LMTP, through the queue and outbound', async () => {
    const main = await startSink({ host: '127.0.0.1', mode: 'lmtp' })
    const other = await startSink({ host: '127.0.0.1', mode: 'lmtp' })
    sinks.push(main, other)
    fs.writeFileSync(
      path.join(cfg(), 'lmtp.ini'),
      `host=127.0.0.1\nport=${main.port}\n[other.test]\nport=${other.port}\n`,
    )
    fs.writeFileSync(path.join(cfg(), 'plugins'), 'queue/lmtp\n')
    const server: Server = await createServer({ config: { dir: cfg(), watch: false }, log: { sinks: [recordSink()] } })
    const [l] = await server.listen()
    try {
      assert.match(await send(l?.info.port ?? 0, ['user@test.com', 'x@other.test']), /^250 /)
      await waitFor(() => main.messages.length > 0 && other.messages.length > 0, 'both LMTP deliveries')
      assert.deepEqual(main.messages[0]?.to, ['user@test.com'])
      assert.deepEqual(other.messages[0]?.to, ['x@other.test'])
      assert.match(main.messages[0]?.body.toString() ?? '', /to the store/)
    } finally {
      await server.close()
    }
  })

  it('leaves mail another queue plugin wants', async () => {
    fs.writeFileSync(path.join(cfg(), 'plugins'), 'wants_other\nqueue/lmtp\n')
    fs.writeFileSync(path.join(cfg(), 'services'), 'smtp\n')
    const server: Server = await createServer({ config: { dir: cfg(), watch: false }, log: { sinks: [recordSink()] } })
    const [l] = await server.listen()
    try {
      assert.match(await send(l?.info.port ?? 0, ['user@test.com']), /^451 4\.3\.0 Queuing declined/)
    } finally {
      await server.close()
    }
  })

  it('delivers cross-domain alias via LMTP when queue.wants=outbound targets an lmtp.ini domain (aliases#25)', async () => {
    const second = await startSink({ host: '127.0.0.1', mode: 'lmtp' })
    sinks.push(second)
    fs.writeFileSync(
      path.join(root, 'plugins', 'alias_cross.js'),
      [
        'exports.hook_rcpt = function (next, connection, params) {',
        '  const rcpt = params[0]',
        "  if (rcpt.address() === 'me@first.domain') {",
        '    connection.transaction.rcpt_to.pop()',
        "    connection.transaction.rcpt_to.push(new rcpt.constructor('<me@second.domain>'))",
        "    connection.transaction.notes.set('queue.wants', 'outbound')",
        '    return next(OK)',
        '  }',
        '  next()',
        '}',
      ].join('\n') + '\n',
    )
    fs.writeFileSync(
      path.join(cfg(), 'lmtp.ini'),
      `host=127.0.0.1\nport=24\n[second.domain]\nhost=127.0.0.1\nport=${second.port}\n`,
    )
    fs.writeFileSync(path.join(cfg(), 'services'), 'smtp\noutbound\n')
    fs.writeFileSync(path.join(cfg(), 'plugins'), 'alias_cross\nqueue/lmtp\n')
    const server: Server = await createServer({ config: { dir: cfg(), watch: false }, log: { sinks: [recordSink()] } })
    const [l] = await server.listen()
    try {
      assert.match(await send(l?.info.port ?? 0, ['me@first.domain']), /^250 /)
      await waitFor(() => second.messages.length > 0, 'the LMTP delivery to second.domain')
      assert.deepEqual(second.messages[0]?.to, ['me@second.domain'])
      // Unconfigured domain with queue.wants=outbound is left for outbound, not routed to LMTP [main]
      fs.writeFileSync(
        path.join(root, 'plugins', 'wants_outbound_ext.js'),
        "exports.hook_data = function (next, connection) { connection.transaction.notes.set('queue.wants', 'outbound'); next() }\n",
      )
      fs.writeFileSync(path.join(cfg(), 'plugins'), 'wants_outbound_ext\nqueue/lmtp\n')
      fs.writeFileSync(path.join(cfg(), 'services'), 'smtp\n')
      const extServer: Server = await createServer({
        config: { dir: cfg(), watch: false },
        log: { sinks: [recordSink()] },
      })
      const [extL] = await extServer.listen()
      try {
        assert.match(await send(extL?.info.port ?? 0, ['user@test.com']), /^451 4\.3\.0 Queuing declined/)
      } finally {
        await extServer.close()
      }
    } finally {
      await server.close()
    }
  })

  it('get_mx gives the lmtp.ini target for mail it queued on each attempt, nothing for other mail', () => {
    const config = (
      lmtpSchema['~standard'].validate({ main: { host: 'h' }, 'a.test': { port: '2424' } }) as {
        value: unknown
      }
    ).value
    const ask = (transport: string, domain: string) =>
      (lmtpPlugin.hooks as unknown as { get_mx: (ctx: unknown, d: string) => unknown }).get_mx(
        { config, delivery: { item: { destination: { transport } } } },
        domain,
      )
    assert.deepEqual(ask('lmtp', 'A.test'), [{ exchange: 'h', priority: 0, port: 2424, lmtp: true, fromDns: false }])
    assert.deepEqual(ask('lmtp', 'b.test'), [{ exchange: 'h', priority: 0, port: 24, lmtp: true, fromDns: false }])
    assert.equal(ask('smtp', 'a.test'), undefined)
  })

  it('reads lmtp.ini as v3 did: 127.0.0.1:24 by default, sections per domain', () => {
    const v = (x: unknown) =>
      (lmtpSchema['~standard'].validate(x) as { value: { main: unknown; domains: Map<string, unknown> } }).value
    assert.deepEqual(v(undefined).main, { host: '127.0.0.1', port: 24 })
    assert.deepEqual(v({ main: { host: 'h' }, 'A.test': { port: '2424' } }).domains.get('a.test'), {
      host: 'h',
      port: 2424,
    })
  })
})
