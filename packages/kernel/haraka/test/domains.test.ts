import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { domainTableRef } from '#core'
import { queueStoreRef } from '#queue'
import { createServer, definePlugin, type Server } from 'haraka'
import { hostList, listed } from '../src/domains.ts'
import { waitFor } from '@haraka/testing'
import { startSink } from '../../../../conformance/outbound/sink.ts'
import { Client, noPtr, recordSink } from './support.ts'

describe('hostList (config/host_list, haraka/Haraka#3716 and #3719)', () => {
  const skipped: string[] = []
  const table = hostList(['haraka.local', '^mx[0-9]+\\.haraka\\.test$', '[192.0.2.1]'], [], (p) => skipped.push(p))

  it('is local for a listed name, in any case and with a trailing dot', () => {
    assert.equal(listed(table, 'haraka.local'), true)
    assert.equal(listed(table, 'Haraka.LOCAL.'), true)
    assert.equal(listed(table, '[192.0.2.1]'), true)
  })

  it('matches a ^…$ entry as a case-insensitive regex, anchored as a whole', () => {
    assert.equal(listed(table, 'MX1.haraka.test'), true)
    assert.equal(listed(table, 'mx1.haraka.test.example.com'), false)
    const alternation = hostList(['^a\\.example\\.com|b\\.example\\.com$'], [], () => undefined)
    assert.equal(listed(alternation, 'a.example.com'), true)
    assert.equal(listed(alternation, 'a.example.com.evil.net'), false)
    assert.equal(listed(alternation, 'evil.b.example.com'), false)
  })

  it('reads an entry without ^…$ literally', () => {
    const literal = hostList(['.*\\.example\\.net'], [], () => undefined)
    assert.equal(listed(literal, 'mx.example.net'), false)
    assert.equal(literal.pattern, null)
  })

  it('is not local for an unlisted domain', () => {
    assert.equal(listed(table, 'example.com'), false)
    assert.equal(listed(table, ''), false)
    assert.deepEqual(skipped, [])
  })

  it('skips an invalid regex and keeps the rest; the deprecated host_list_regex entries are regexes', () => {
    const bad: string[] = []
    const t = hostList(['^*.example.com$', '^mx[0-9]\\.example\\.com$'], ['.*\\.legacy\\.test'], (p) => bad.push(p))
    assert.deepEqual(bad, ['*.example.com'])
    assert.equal(listed(t, 'mx1.example.com'), true)
    assert.equal(listed(t, 'www.example.com'), false)
    assert.equal(listed(t, 'a.legacy.test'), true)
  })

  // GHSA-xf4w-8v5p-24pc class: a domain named after an Object.prototype member is no listed name
  it('does not read a prototype member as a listed name', () => {
    for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty'])
      assert.equal(listed(table, name), false)
  })
})

describe('the core domain table reads config/host_list', () => {
  const http = { main: { enabled: false } }
  const relay = definePlugin({
    name: 'relay_from',
    hooks: {
      connect: (ctx) => void (ctx.session.remote.ip === '192.0.2.77' && ctx.session.setRelaying(true)),
      // an alias plugin's accept of an address it forwards elsewhere
      rcpt: (_ctx, rcpt) => (rcpt.address.host === 'forwarded.test' ? { action: 'accept' } : undefined),
    },
  })

  async function send(server: Server, to: string, ip = '192.0.2.9'): Promise<string[]> {
    const c = server.inject('mx', { ip, port: 1 })
    const out: string[] = []
    for (const l of ['', 'EHLO c.test', 'MAIL FROM:<s@src.test>', `RCPT TO:<${to}>`]) {
      if (l) c.write(`${l}\r\n`)
      out.push((await c.read()).toString())
    }
    if (out[3]?.startsWith('250')) {
      c.write('DATA\r\n')
      await c.read()
      c.write('Subject: t\r\n\r\nbody\r\n.\r\n')
      out.push((await c.read()).toString())
    }
    await c.end()
    return out.slice(3).map((l) => l.slice(0, 3))
  }

  it('without local delivery: inbound mail no queue hook takes is deferred; relayed mail goes to outbound', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-domains-'))
    const server = await createServer({
      config: {
        http,
        me: 'mx.test',
        host_list: ['haraka.local', '^mx[0-9]+\\.haraka\\.test$'],
        smtp: { 'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none' } },
        queue: { main: { dir: path.join(dir, 'queue') } },
        plugins: ['no-ptr', 'relay_from'],
      },
      plugins: [noPtr, relay],
      log: { sinks: [recordSink()] },
    })
    try {
      await server.listen()
      const domains = server.services.get(domainTableRef)
      assert.equal(await domains.kind('MX7.haraka.test'), 'local')
      assert.equal(await domains.first(), 'haraka.local')
      assert.equal(await domains.kind('far.test'), null)
      assert.deepEqual(await send(server, 'u@haraka.local'), ['250', '451'])
      assert.deepEqual(await send(server, 'u@mx1.haraka.test'), ['250', '451'])
      assert.deepEqual(await send(server, 'u@far.test'), ['550'])
      // v3 after haraka/Haraka#3716 (d1124ec): 451 whatever the recipients' domains
      assert.deepEqual(await send(server, 'u@forwarded.test'), ['250', '451'])
      assert.deepEqual(await send(server, 'u@far.test', '192.0.2.77'), ['250', '250'])
      // nothing here delivers to the store: outbound and its route hook take the listed domain too
      assert.deepEqual(await send(server, 'u@haraka.local', '192.0.2.77'), ['250', '250'])
      const items = (await server.services.get(queueStoreRef).list({}, { limit: 10 })).items
      assert.deepEqual(items.map((i) => [i.destination.domain, i.destination.class]).sort(), [
        ['far.test', 'remote'],
        ['haraka.local', 'remote'],
      ])
    } finally {
      await server.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reloads config/host_list and host_list_regex, and keeps smtp.ini host_list', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-domains-reload-'))
    const cfg = path.join(root, 'config')
    fs.mkdirSync(cfg)
    const files: Record<string, string> = {
      me: 'mx.test\n',
      services: 'smtp\n',
      'http.ini': '[main]\nenabled=false\n',
      'smtp.ini': '[main]\nhost_list=ini.test\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
      host_list: '# domains\nfirst.test\n',
    }
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(cfg, f), text)
    const log = recordSink()
    const server = await createServer({ config: { dir: cfg, watch: false }, log: { sinks: [log] } })
    try {
      const domains = server.services.get(domainTableRef)
      assert.equal(await domains.kind('first.test'), 'local')
      assert.equal(await domains.kind('ini.test'), 'local')
      assert.equal(await domains.first(), 'ini.test')
      fs.writeFileSync(path.join(cfg, 'host_list'), 'second.test\n^(bad$\n')
      fs.writeFileSync(path.join(cfg, 'host_list_regex'), '.*\\.legacy\\.test\n')
      await server.reload()
      assert.equal(await domains.kind('first.test'), null)
      assert.equal(await domains.kind('second.test'), 'local')
      assert.equal(await domains.kind('a.legacy.test'), 'local')
      assert.equal(await domains.kind('ini.test'), 'local')
      assert.match(log.text(), /config\/host_list: skipping \(bad: /)
    } finally {
      await server.close()
      delete process.env.HARAKA
      delete process.env.HARAKA_TEST_ROOT
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('v3 plugins: domains.mjs and the route hook', () => {
  it('a v3 route hook sends remote mail to a smarthost, asking domains.mjs which domains are local', async () => {
    const sink = await startSink({ host: '127.0.0.1' })
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-domains-v3-'))
    const cfg = path.join(root, 'config')
    fs.mkdirSync(cfg)
    fs.mkdirSync(path.join(root, 'plugins'))
    fs.writeFileSync(
      path.join(root, 'plugins', 'smarthost.js'),
      `exports.register = function () { this.domains = this.haraka_require('domains.mjs') }
exports.hook_connect = function (next, connection) { connection.relaying = true; next() }
exports.hook_route = function (next, hmail, route) {
  globalThis.kinds.push([route.domain, this.domains.kind(route.domain), this.domains.kind('Haraka.LOCAL.')])
  if (this.domains.kind(route.domain) === 'local') return next()
  next(OK, { relay: { host: '127.0.0.1', port: ${sink.port} } })
}
`,
    )
    const files: Record<string, string> = {
      me: 'mx.test\n',
      plugins: 'smarthost\n',
      services: 'smtp\noutbound\n',
      'http.ini': '[main]\nenabled=false\n',
      'smtp.ini': '[main]\nnodes=0\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
      'outbound.ini': '[main]\npoll=50ms\n[tls]\nmode=none\n',
      host_list: 'haraka.local\n',
    }
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(cfg, f), text)
    const kinds: unknown[] = []
    Object.assign(globalThis, { kinds })
    process.env.HARAKA = root
    process.env.HARAKA_TEST_ROOT = root
    const server = await createServer({ config: { dir: cfg, watch: false }, log: { sinks: [recordSink()] } })
    try {
      const port = (await server.listen())[0]?.info.port as number
      const c = await Client.connect(port)
      await c.read()
      await c.send('EHLO c.test')
      await c.send('MAIL FROM:<s@src.test>')
      assert.match(await c.send('RCPT TO:<x@far.test>'), /^250 /)
      await c.send('DATA')
      c.write('Subject: t\r\n\r\nbody\r\n.\r\n')
      assert.match(await c.read(), /^250 /)
      c.close()
      await waitFor(() => sink.messages[0], 'the smarthost delivery')
      assert.deepEqual(sink.messages[0]?.to, ['x@far.test'])
      assert.deepEqual(kinds, [['far.test', null, 'local']])
    } finally {
      await server.close()
      await sink.close()
      delete process.env.HARAKA
      delete process.env.HARAKA_TEST_ROOT
      delete (globalThis as { kinds?: unknown }).kinds
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
