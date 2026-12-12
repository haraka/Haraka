import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import tls from 'node:tls'
import path from 'node:path'
import https from 'node:https'
import { pathToFileURL } from 'node:url'
import { after, before, describe, it } from 'node:test'
import { createServiceRef } from '#core'
import { waitFor } from '@haraka/testing'
import { createInProcessNotifier, createMemoryBlobStore, createMemoryDriver, storeServiceRef } from 'haraka-suite/store'
import { startSink } from '../../../../conformance/outbound/sink.ts'
import { definePlugin } from '../src/define.ts'
import { createServer } from 'haraka-suite'
import { createServer as createMta } from '../src/create-server.ts'
import { SUITE_PLUGINS } from '../src/extension.ts'
import type { Server } from '../src/server.ts'
import { Client, recordSink } from './support.ts'

const work = path.join(import.meta.dirname, '..', '..', '..', '..', '.work')

const ECHO = `
import { createServiceRef } from ${JSON.stringify('haraka/core')}
export const echoRef = createServiceRef('test.echo')
let healthy = true
export const service = (ctx) => ({
  name: 'echo',
  tcp: [
    {
      listener: 'echo',
      handler: {
        createEngine: () => ({
          buffered: 0,
          push: (bytes) => [{ type: 'write', bytes }],
          submit: () => [],
          transport: () => [],
        }),
        onEvent: () => undefined,
      },
    },
  ],
  http: [
    { prefix: '/echo', auth: 'none', handle: async (req) => new Response('echo ' + new URL(req.url).pathname + ' ' + ctx.me) },
    { prefix: '/echo/boom', auth: 'none', handle: async () => { throw new Error('mount failed') } },
    { prefix: '/echo/health', auth: 'none', handle: async () => { healthy = !healthy; return new Response(String(healthy)) } },
    { prefix: '/user', auth: 'user', handle: async (req) => new Response(await req.text()) },
    { prefix: '/cookie', auth: 'none', handle: async () => new Response('c', { headers: [['set-cookie', 'a=1'], ['set-cookie', 'b=2'], ['x-other', 'y']] }) },
    {
      prefix: '/ws',
      auth: 'user',
      handle: async () => new Response('upgrade required', { status: 426 }),
      upgrade: (_req, socket) => socket.end('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: test\\r\\nConnection: Upgrade\\r\\n\\r\\nhello'),
    },
    { prefix: '/ws-throws', auth: 'none', handle: async () => new Response(null, { status: 426 }), upgrade: () => { throw new Error('upgrade threw') } },
    { prefix: '/ws-rejects', auth: 'none', handle: async () => new Response(null, { status: 426 }), upgrade: async () => { throw new Error('upgrade rejected') } },
    { prefix: '/empty', auth: 'none', handle: async () => new Response(null, { status: 204 }) },
    { prefix: '/big', auth: 'none', handle: async () => new Response(new Uint8Array(8 << 20)) },
    {
      prefix: '/broken',
      auth: 'none',
      handle: async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode('partial'))
              c.error(new Error('stream broke'))
            },
          }),
        ),
    },
  ],
  provides: [{ ref: echoRef, impl: { hello: () => 'hi' } }],
  start: async () => undefined,
  drain: async () => undefined,
  health: () => [{ name: 'echo', ok: healthy }],
})
`

describe('service composition from config/services, daemon config dir', () => {
  let root: string
  let server: Server
  let http: number
  const sink = recordSink()
  before(async () => {
    fs.mkdirSync(work, { recursive: true })
    root = fs.mkdtempSync(path.join(work, 'compose-'))
    fs.mkdirSync(path.join(root, 'config'))
    fs.writeFileSync(path.join(root, 'echo.ts'), ECHO)
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"compose-test","type":"module"}')
    fs.writeFileSync(path.join(root, 'quiet.ts'), "export default () => ({ name: 'quiet' })\n")
    fs.writeFileSync(
      path.join(root, 'config', 'services'),
      `smtp\n${path.join(root, 'echo.ts')}\n${pathToFileURL(path.join(root, 'quiet.ts')).href}\n`,
    )
    fs.copyFileSync(
      path.join(import.meta.dirname, '..', '..', '..', '..', 'test', 'fixtures', 'tls', 'key.pem'),
      path.join(root, 'config', 'tls_key.pem'),
    )
    fs.copyFileSync(
      path.join(import.meta.dirname, '..', '..', '..', '..', 'test', 'fixtures', 'tls', 'cert.pem'),
      path.join(root, 'config', 'tls_cert.pem'),
    )
    fs.writeFileSync(path.join(root, 'config', 'me'), 'compose.test\n')
    fs.writeFileSync(path.join(root, 'config', 'echo.ini'), '[listener:echo]\nhost=127.0.0.1\nport=0\n')
    fs.writeFileSync(path.join(root, 'config', 'http.ini'), '[main]\nport=0\ntls=true\n')
    fs.writeFileSync(path.join(root, 'config', 'log.ini'), '[main]\nlevel=warn\nformat=json\n')
    fs.writeFileSync(
      path.join(root, 'config', 'smtp.ini'),
      '[main]\nexplain_keep=1\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=starttls\n',
    )
    server = await createServer({ config: { dir: path.join(root, 'config') }, log: { sinks: [sink] } })
    await server.listen()
    http = server.http?.port as number
  })
  after(async () => {
    await server.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  const get = (p: string, opts: https.RequestOptions = {}, body?: string) =>
    new Promise<{ status: number; headers: Record<string, unknown>; text: string }>((resolve, reject) => {
      const req = https.request(
        { host: '127.0.0.1', port: http, path: p, rejectUnauthorized: false, ...opts },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () =>
            resolve({ status: res.statusCode as number, headers: res.headers, text: Buffer.concat(chunks).toString() }),
          )
          res.on('error', reject)
        },
      )
      req.on('error', reject)
      req.end(body)
    })

  it('mounts TCP and HTTP from the service, longest prefix first, with health in readyz', async () => {
    const echo = server.listeners.find((l) => l.name === 'echo')
    assert.ok(echo)
    const sock = net.connect(echo.port, '127.0.0.1')
    const got = await new Promise<string>((resolve) => {
      sock.once('data', (d) => resolve(d.toString()))
      sock.write('ping')
    })
    sock.destroy()
    assert.equal(got, 'ping', sink.text())
    assert.equal((await get('/echo/x')).text, 'echo /echo/x compose.test')
    assert.equal((await get('/echo/boom')).status, 500)
    const cookie = await get('/cookie')
    assert.deepEqual(cookie.headers['set-cookie'], ['a=1', 'b=2'])
    assert.equal((await get('/empty')).status, 204)
    assert.equal((await get('/big')).text.length, 8 << 20)
    await assert.rejects(get('/broken'))
    assert.equal((await get('/user', { method: 'POST' }, 'payload')).text, 'payload')
    assert.equal((await get('/api/v1/readyz')).status, 200)
    await get('/echo/health')
    assert.equal((await get('/api/v1/readyz')).status, 503)
    await get('/echo/health')
    assert.equal(server.health().ready, true)
    assert.ok((await server.reload()).length >= 0)
    const c = await Client.connect(server.listeners.find((l) => l.name === 'mx')?.port as number)
    await c.read()
    assert.match(await c.send('EHLO x'), /STARTTLS/)
    for (const n of [1, 2]) {
      await c.send('MAIL FROM:<a@b.test>')
      await c.send('RSET')
      void n
    }
    c.close()
    const raw = await new Promise<string>((resolve) => {
      const s = tls.connect({ port: http, host: '127.0.0.1', rejectUnauthorized: false }, () =>
        s.write('GET /echo/old HTTP/1.0\r\n\r\n'),
      )
      let got = ''
      s.on('data', (d) => {
        got += d
      })
      s.on('end', () => resolve(got))
    })
    assert.match(raw, /echo \/echo\/old/)
    const upgrade = (p: string) =>
      new Promise<string>((resolve) => {
        const s = tls.connect({ port: http, host: '127.0.0.1', rejectUnauthorized: false }, () =>
          s.write(`GET ${p} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n`),
        )
        let got = ''
        s.on('data', (d) => {
          got += d
        })
        s.on('error', () => undefined)
        s.on('close', () => resolve(got))
      })
    assert.match(await upgrade('/ws'), /^HTTP\/1\.1 101 [\s\S]*hello$/)
    assert.match(await upgrade('/nothing'), /^HTTP\/1\.1 404 /)
    for (const [p, why] of [
      ['/ws-throws', 'upgrade threw'],
      ['/ws-rejects', 'upgrade rejected'],
    ] as const) {
      assert.equal(await upgrade(p), '')
      const record = sink.records.find((r) => r.msg.includes(`upgrade ${p} failed: ${why}`))
      assert.ok(record?.conn_id, sink.text())
    }
  })
})

describe('createServer failures and library-mode stores', () => {
  it('refuses a module without a factory, a mount without a listener section, implicit TLS without a cert', async () => {
    fs.mkdirSync(work, { recursive: true })
    const bad = path.join(work, `bad-${process.pid}.ts`)
    fs.writeFileSync(bad, 'export const nothing = 1\n')
    const nolisten = path.join(work, `nolisten-${process.pid}.ts`)
    fs.writeFileSync(nolisten, "export default () => ({ name: 'nolisten', tcp: [{ listener: 'x', handler: {} }] })\n")
    const log = { sinks: [recordSink()] }
    await assert.rejects(
      createServer({ config: { services: ['smtp', bad], smtp: { 'listener:a': { port: 0 } } }, log }),
      /exports no service factory/,
    )
    const s = await createServer({ config: { services: [nolisten], http: { main: { enabled: false } } }, log })
    await assert.rejects(s.listen(), /nolisten\.ini has no \[listener:x\]/)
    await s.close()
    await assert.rejects(
      createServer({ config: { smtp: { 'listener:a': { port: 0, tls: 'implicit' } } }, log }),
      /implicit TLS needs/,
    )
    fs.rmSync(bad)
    fs.rmSync(nolisten)
  })

  it('a failed boot releases what it opened: plugin shutdown steps, booted services, the queue', async () => {
    const { definePlugin } = await import('haraka')
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-failed-boot-'))
    try {
      fs.mkdirSync(path.join(root, 'config'))
      fs.writeFileSync(path.join(root, 'config', 'plugins'), 'closer\n')
      const held = path.join(root, 'held.ts')
      fs.writeFileSync(
        held,
        `import fs from 'node:fs'\nexport const service = () => ({ name: 'held', drain: () => fs.writeFileSync(${JSON.stringify(path.join(root, 'drained'))}, '') })\n`,
      )
      fs.writeFileSync(path.join(root, 'config', 'services'), `smtp\n${held}\n@haraka/no-such-service\n`)
      fs.writeFileSync(path.join(root, 'config', 'http.ini'), '[main]\nenabled = false\n')
      let shutDown = false
      const closer = definePlugin({
        name: 'closer',
        setup(env) {
          env.onShutdown(() => {
            shutDown = true
          })
        },
      })
      await assert.rejects(
        createServer({ config: { dir: path.join(root, 'config') }, plugins: [closer], log: { sinks: [recordSink()] } }),
        /no-such-service/,
      )
      assert.equal(shutDown, true)
      assert.ok(fs.statSync(path.join(root, 'queue')).isDirectory())
      assert.ok(fs.existsSync(path.join(root, 'drained')))
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('an init_master crash stops boot; workers run init_child', async () => {
    const { definePlugin } = await import('haraka')
    const ran: string[] = []
    const boom = definePlugin({
      name: 'boom',
      hooks: {
        init_master: () => {
          throw new Error('init fail')
        },
        init_child: () => void ran.push('child'),
      },
    })
    const log = { sinks: [recordSink()] }
    const cfg = { plugins: 'boom', http: { main: { enabled: false } }, smtp: { 'listener:a': { port: 0 } } }
    await assert.rejects(createServer({ config: cfg, plugins: [boom], log }), /boom/)
    process.env.HARAKA_WORKER = '2'
    try {
      const s = await createServer({ config: cfg, plugins: [boom], log })
      assert.deepEqual(ran, ['child'])
      await s.close()
    } finally {
      delete process.env.HARAKA_WORKER
    }
  })

  it('store.ini picks the search index: fts5 in its own process, an unknown one refuses to boot', async () => {
    const log = { sinks: [recordSink()] }
    const base = { services: ['store'], http: { main: { enabled: false } } }
    await assert.rejects(
      createServer({
        config: { ...base, store: { main: { driver: 'memory', blob: 'memory', search: 'bogus' } } },
        log,
      }),
      /search bogus is not built in/,
    )
    await assert.rejects(
      createServer({ config: { ...base, store: { main: { driver: 'bogus', search: 'none' } } }, log }),
      /driver bogus is not built in/,
    )
    const dir = `.work/search-${process.pid}`
    const s = await createServer({
      config: {
        ...base,
        store: {
          main: { driver: 'memory', blob: 'pack', search: 'fts5' },
          search: { dir },
          pack: { dir: `${dir}/pack` },
        },
      },
      log,
    })
    try {
      await s.listen()
      assert.ok(s.health().checks.some((c) => c.name === 'store'))
    } finally {
      await s.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('builds the store service from injected drivers; drain stops accepting', async () => {
    const custom = createServiceRef<string>('test.custom')
    const s = await createServer({
      config: {
        smtp: { 'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none' } },
        http: { main: { enabled: false } },
      },
      store: {
        mailStore: createMemoryDriver(),
        blobs: createMemoryBlobStore(),
        notifier: createInProcessNotifier(),
        search: null as never,
      },
      services: [{ ref: custom, impl: 'x' }],
      log: { sinks: [recordSink()] },
    })
    const [mx] = await s.listen()
    assert.ok(mx)
    assert.equal(s.health().ready, true)
    assert.equal(await s.explain('none' as never), null)
    await s.drain(100)
    await s.drain(100)
    assert.equal(s.health().ready, false)
    await assert.rejects(Client.connect(mx.info.port))
    await s.close()
    await s.close()
    assert.equal(s.health().live, false)
    void storeServiceRef
  })
})

describe('a v3 install without config/services', () => {
  it('composes smtp and outbound, as v3 ran both: relayed mail is delivered', async () => {
    fs.mkdirSync(work, { recursive: true })
    const root = fs.mkdtempSync(path.join(work, 'v3-services-'))
    const sink = await startSink()
    const relay = definePlugin({ name: 'relay_all', hooks: { connect: (ctx) => void ctx.session.setRelaying(true) } })
    const files: Record<string, string> = {
      plugins: 'relay_all\n',
      'http.ini': '[main]\nenabled=false\n',
      'smtp.ini': '[main]\nlisten=127.0.0.1:0\n',
      'outbound.ini': `[main]\npoll=50ms\n[tls]\nmode=none\n[relay]\nhost=127.0.0.1\nport=${sink.port}\n`,
    }
    fs.mkdirSync(path.join(root, 'config'))
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(root, 'config', f), text)
    const s = await createMta({
      config: { dir: path.join(root, 'config') },
      plugins: [relay],
      log: { sinks: [recordSink()] },
    })
    try {
      const [mx] = await s.listen()
      const c = await Client.connect(mx?.info.port ?? 0)
      await c.read()
      await c.send('EHLO c.test')
      await c.send('MAIL FROM:<a@src.test>')
      assert.match(await c.send('RCPT TO:<b@far.test>'), /^250 /)
      await c.send('DATA')
      c.write('Subject: relayed\r\n\r\nbody\r\n.\r\n')
      assert.match(await c.read(), /^250 /)
      await c.send('QUIT')
      const got = await waitFor(() => sink.messages[0], 'the relayed message')
      assert.deepEqual(got.to, ['b@far.test'])
    } finally {
      await s.close()
      await sink.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
  it('has no HTTP listener unless http.ini or config/services asks for one: v3 had none', async () => {
    fs.mkdirSync(work, { recursive: true })
    const root = fs.mkdtempSync(path.join(work, 'v3-http-'))
    fs.mkdirSync(path.join(root, 'config'))
    const boot = async (files: Record<string, string>) => {
      for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(root, 'config', f), text)
      const s = await createMta({ config: { dir: path.join(root, 'config') }, log: { sinks: [recordSink()] } })
      await s.listen()
      const on = s.http !== undefined && s.http !== null
      await s.close()
      return on
    }
    try {
      assert.equal(await boot({ plugins: '', 'smtp.ini': '[main]\nlisten=127.0.0.1:0\n' }), false)
      assert.equal(await boot({ 'http.ini': '[main]\nenabled=true\nport=0\n' }), true)
      assert.equal(await boot({ 'http.ini': '[main]\nport=0\n', services: 'smtp\n' }), true)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  // No local delivery runs, so v3's answer: a 250 here would leave the mail in the queue for ever
  it('answers 451 for mail to its own domains that no queue plugin took', async () => {
    fs.mkdirSync(work, { recursive: true })
    const root = fs.mkdtempSync(path.join(work, 'v3-local-'))
    fs.mkdirSync(path.join(root, 'config'))
    const files: Record<string, string> = {
      plugins: 'accept_rcpt\n',
      'http.ini': '[main]\nenabled=false\n',
      'smtp.ini': '[main]\nlisten=127.0.0.1:0\nhost_list=here.test\n',
    }
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(root, 'config', f), text)
    const accept = definePlugin({ name: 'accept_rcpt', hooks: { rcpt: () => ({ action: 'accept' }) } })
    const s = await createMta({
      config: { dir: path.join(root, 'config') },
      plugins: [accept],
      log: { sinks: [recordSink()] },
    })
    try {
      const [mx] = await s.listen()
      const c = await Client.connect(mx?.info.port ?? 0)
      await c.read()
      await c.send('EHLO c.test')
      await c.send('MAIL FROM:<a@src.test>')
      assert.match(await c.send('RCPT TO:<b@here.test>'), /^250 /)
      await c.send('DATA')
      c.write('Subject: local\r\n\r\nbody\r\n.\r\n')
      assert.match(await c.read(), /^451 4\.3\.0 Queuing declined or disabled/)
      await c.send('QUIT')
    } finally {
      await s.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('without haraka-suite, a suite service in config/services fails the boot and names the package to install', async () => {
    const log = { sinks: [recordSink()] }
    for (const [service, message] of [
      [
        'store',
        /config\/services names store, a haraka-suite service: install haraka-suite and run the haraka command/,
      ],
      ['deliver', /config\/services names deliver, a haraka-suite service: install haraka-suite/],
      ['imap', /config\/services names imap, a haraka-suite service: install haraka-suite/],
      ['@haraka/imap', /config\/services names @haraka\/imap; did you mean imap\?/],
      ['@haraka/onboard/dkim', /config\/services names @haraka\/onboard\/dkim; did you mean dkim-keys\?/],
      [
        '@haraka/not-installed',
        /names @haraka\/not-installed, which is not installed: install haraka-suite \(or @haraka\/not-installed\)/,
      ],
    ] as const) {
      await assert.rejects(createMta({ config: { services: ['smtp', service] }, log }), message)
    }
  })

  // mail.baudehlo.com's unit ran src/cli.ts, the MTA's main, for a suite config
  it('without haraka-suite, a missing suite plugin in config/plugins fails the boot and names the haraka command', async () => {
    for (const name of SUITE_PLUGINS)
      await assert.rejects(
        createMta({ config: { plugins: [name] }, log: { sinks: [recordSink()] } }),
        new RegExp(
          `config/plugins names ${name}, a haraka-suite plugin: install haraka-suite and run the haraka command`,
        ),
      )
  })

  it('a v3 plugin haraka does not install fails the boot naming its npm package; an unknown name does not', async () => {
    await assert.rejects(
      createMta({ config: { plugins: ['wildduck'] }, log: { sinks: [recordSink()] } }),
      /plugin wildduck not found in \S+ or node_modules: run npm install haraka-plugin-wildduck in the install directory$/,
    )
    await assert.rejects(
      createMta({ config: { plugins: ['no-such-plugin'] }, log: { sinks: [recordSink()] } }),
      /plugin no-such-plugin not found in \S+ or node_modules$/,
    )
  })

  it("without haraka-suite, the install's own plugin of a suite plugin's name runs", async () => {
    fs.mkdirSync(work, { recursive: true })
    const root = fs.mkdtempSync(path.join(work, 'own-imip-'))
    fs.mkdirSync(path.join(root, 'config'))
    fs.mkdirSync(path.join(root, 'plugins'))
    fs.writeFileSync(
      path.join(root, 'plugins', 'imip.js'),
      "export default { kind: 'plugin', name: 'imip', hooks: { rcpt: () => ({ action: 'reject', code: 550, enhanced: '5.7.1', text: 'own imip' }) } }\n",
    )
    const files: Record<string, string> = {
      plugins: 'imip\n',
      'http.ini': '[main]\nenabled=false\n',
      'smtp.ini': '[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
    }
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(root, 'config', f), text)
    const s = await createMta({ config: { dir: path.join(root, 'config') }, log: { sinks: [recordSink()] } })
    try {
      const c = s.inject('mx', { ip: '192.0.2.10', port: 1 })
      const say = async (line: string) => {
        c.write(`${line}\r\n`)
        return (await c.read()).toString()
      }
      await c.read()
      await say('EHLO client.test')
      await say('MAIL FROM:<a@src.test>')
      assert.match(await say('RCPT TO:<b@far.test>'), /^550 .*own imip/)
      await c.end()
    } finally {
      await s.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
