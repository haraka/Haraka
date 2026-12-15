import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { closedPort } from '@haraka/testing'
import { createServer, type Server } from 'haraka'
import { type Sink, startSink, testCerts } from '../../../../../conformance/outbound/sink.ts'
import { Client, recordSink } from '../support.ts'
import { createLogger, textSink } from '#core'
import { hostList, SmtpClient } from '#outbound'
import { tlsMode } from '../../src/plugin-bundled/auth-proxy.ts'
import { openDownstream } from '../../src/plugin-bundled/downstream.ts'
import {
  authBridgeSchema,
  authProxySchema,
  parseHost,
  proxyAuth,
  proxyDirectory,
} from '../../src/plugin-bundled/index.ts'

/** auth/auth_proxy and auth/auth_bridge through the real server: SMTP AUTH checked against downstream SMTP peers. */
let root: string
const fixtures = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'test', 'fixtures', 'tls')
const cfg = () => path.join(root, 'config')
const b64 = (s: string) => Buffer.from(s).toString('base64')
const sinks: Sink[] = []
const tls = { key: testCerts.key, cert: testCerts.cert }
let dead: number

async function serve(plugin: string, files: Record<string, string>): Promise<{ port: number; server: Server }> {
  fs.writeFileSync(path.join(cfg(), 'plugins'), `${plugin}\n`)
  for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(cfg(), f), t)
  const server = await createServer({ config: { dir: cfg(), watch: false }, log: { sinks: [recordSink()] } })
  return { port: (await server.listen())[0]?.info.port ?? 0, server }
}

async function login(port: number, user: string, pass: string): Promise<string> {
  const c = await Client.connect(port)
  await c.read()
  await c.send('EHLO client.test')
  await c.send('STARTTLS')
  await c.starttls()
  await c.send('EHLO client.test')
  const r = await c.send(`AUTH PLAIN ${b64(`\0${user}\0${pass}`)}`)
  c.close()
  return r
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-x-parity-authproxy-'))
  fs.mkdirSync(cfg())
  const files: Record<string, string> = {
    me: 'mx.test\n',
    'http.ini': '[main]\nenabled=false\n',
    'tls.ini': `[main]\nkey=${path.join(fixtures, 'key.pem')}\ncert=${path.join(fixtures, 'cert.pem')}\n`,
    'smtp.ini': '[main]\nnodes=0\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=starttls\n',
  }
  for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(cfg(), f), t)
  dead = await closedPort()
})
after(async () => {
  for (const s of sinks) await s.close()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('auth/auth_proxy', () => {
  it('checks a login against the hosts of its domain, the full user first, then the local part', async () => {
    const full = await startSink({ host: '127.0.0.1', tls, auth: { user: 'alice@example.com', pass: 'pw-a' } })
    const local = await startSink({ host: '127.0.0.1', tls, auth: { user: 'bob', pass: 'pw-b' } })
    sinks.push(full, local)
    const ini = `[main]\ntls=required\n[domains]\nexample.com = 127.0.0.1:${dead}, 127.0.0.1:${full.port}\nexample.net = 127.0.0.1:${local.port}\n`
    const { port, server } = await serve('auth/auth_proxy', { 'auth_proxy.ini': ini })
    try {
      assert.equal(await login(port, 'alice@example.com', 'pw-a'), '235 2.7.0 Authentication successful')
      assert.equal(await login(port, 'alice@example.com', 'nope'), '535 5.7.8 Authentication failed')
      assert.equal(await login(port, 'bob@example.net', 'pw-b'), '235 2.7.0 Authentication successful')
      assert.equal(await login(port, 'carol@elsewhere.test', 'x'), '535 5.7.8 Authentication failed')
      assert.equal(await login(port, 'nodomain', 'x'), '535 5.7.8 Authentication failed')
    } finally {
      await server.close()
    }
  })
})

describe('auth/auth_bridge', () => {
  it("checks every login against smtp_bridge.ini's host", async () => {
    const bridge = await startSink({ host: '127.0.0.1', auth: { user: 'dave', pass: 'pw-d' } })
    sinks.push(bridge)
    const { port, server } = await serve('auth/auth_bridge', {
      'smtp_bridge.ini': `[main]\nhost=127.0.0.1\nport=${bridge.port}\ntls=none\n`,
    })
    try {
      assert.equal(await login(port, 'dave', 'pw-d'), '235 2.7.0 Authentication successful')
      assert.equal(await login(port, 'dave', 'bad'), '535 5.7.8 Authentication failed')
    } finally {
      await server.close()
    }
  })

  it('reads its ini files and host:port as v3', () => {
    const v = <T>(s: { '~standard': { validate(x: unknown): unknown } }, x: unknown) =>
      (s['~standard'].validate(x) as { value: T }).value
    type Proxy = { tls: string; domains: Map<string, string[]> }
    assert.deepEqual(v(authBridgeSchema, undefined), { tls: 'verified', hosts: [] })
    assert.deepEqual(v(authBridgeSchema, { main: { host: 'h', tls: 'none' } }), { tls: 'none', hosts: ['h:25'] })
    assert.deepEqual([...v<Proxy>(authProxySchema, undefined).domains], [])
    assert.equal(v<Proxy>(authProxySchema, { main: { tls: 'Required' } }).tls, 'required')
    assert.deepEqual(v<Proxy>(authProxySchema, { domains: { 'A.test': 'a;b c' } }).domains.get('a.test'), [
      'a',
      'b',
      'c',
    ])
    assert.deepEqual(parseHost('[::1]:587'), { host: '::1', port: 587 })
    assert.deepEqual(parseHost('h'), { host: 'h', port: 25 })
    assert.deepEqual(parseHost('a:b:c'), { host: 'a:b:c', port: 25 })
    assert.deepEqual(v<Proxy>(authProxySchema, { domains: { x: undefined } }).domains.get('x'), [])
  })

  it('the proxy directory knows logins only; unreachable hosts fail the login', async () => {
    const log = createLogger({ sinks: [textSink(() => undefined)], level: 'emerg' }, { scope: 'boot' })
    const d = proxyDirectory((u) => (u === 'known' ? [`127.0.0.1:${dead}`] : []), log)
    assert.equal((await d.principal('proxy:known' as never))?.name, 'known')
    assert.equal(await d.principal('proxy:other' as never), null)
    assert.deepEqual(await d.resolveAddress('a@b'), { type: 'unknown' })
    assert.equal(await d.domain('b'), null)
    assert.equal(await proxyAuth([`127.0.0.1:${dead}`], 'u', 'p', log), false)
  })
})

/** A peer that offers STARTTLS and AUTH PLAIN, refuses STARTTLS with `starttls`, answers AUTH with `auth`, and records every line. */
async function refusingPeer(
  starttls: string,
  auth = '235 2.7.0 ok',
  ehlo = '250-refusing.test\r\n250-STARTTLS\r\n250 AUTH PLAIN\r\n',
): Promise<{ port: number; lines: string[]; close(): Promise<void> }> {
  const lines: string[] = []
  const server = net.createServer((s) => {
    s.write('220 refusing.test ESMTP\r\n')
    let buf = ''
    s.on('data', (d) => {
      buf += d.toString('latin1')
      for (let nl = buf.indexOf('\r\n'); nl >= 0; nl = buf.indexOf('\r\n')) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 2)
        lines.push(line)
        if (/^EHLO/i.test(line)) s.write(ehlo)
        else if (line === 'STARTTLS') s.write(`${starttls}\r\n`)
        else if (/^AUTH/.test(line)) s.write(`${auth}\r\n`)
        else if (line === 'QUIT') s.end('221 bye\r\n')
        else s.write('250 ok\r\n')
      }
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return {
    port: (server.address() as net.AddressInfo).port,
    lines,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

// v3 #3679: auth_proxy sent credentials in cleartext to a backend without STARTTLS
describe('auth_proxy tls= (credentials only over TLS)', () => {
  const log = createLogger({ sinks: [textSink(() => undefined)], level: 'emerg' }, { scope: 'boot' })
  const sawAuth = (s: Sink) => s.commands.some((c) => / AUTH /.test(c))

  it('withholds credentials from a backend without STARTTLS unless tls=none', async () => {
    const plain = await startSink({ host: '127.0.0.1', auth: { user: 'u', pass: 'p' } })
    sinks.push(plain)
    const host = [`127.0.0.1:${plain.port}`]
    assert.equal(await proxyAuth(host, 'u', 'p', log), false)
    assert.equal(await proxyAuth(host, 'u', 'p', log, 'opportunistic'), false)
    assert.equal(await proxyAuth(host, 'u', 'p', log, 'required'), false)
    assert.equal(sawAuth(plain), false, 'no AUTH reached the backend')
    assert.equal(await proxyAuth(host, 'u', 'p', log, 'none'), true)
  })

  it('verifies the certificate by default; required skips the check; a failed host moves on', async () => {
    const untrusted = await startSink({ host: '127.0.0.1', tls, auth: { user: 'u', pass: 'p' } })
    sinks.push(untrusted)
    const host = [`127.0.0.1:${untrusted.port}`]
    assert.equal(await proxyAuth(host, 'u', 'p', log), false)
    assert.equal(sawAuth(untrusted), false, 'no AUTH to an unverified backend')
    assert.equal(await proxyAuth(host, 'u', 'p', log, 'required'), true)
    const plain = await startSink({ host: '127.0.0.1', auth: { user: 'u', pass: 'p' } })
    sinks.push(plain)
    assert.equal(await proxyAuth([`127.0.0.1:${plain.port}`, ...host], 'u', 'p', log, 'required'), true)
  })

  // v3 #3715: only a 235 reply authenticates
  for (const reply of ['250 ok', '200 fine', '199 hmm', '635 2.7.0 nonstandard']) {
    it(`GHSA-qgjx-8j4m-3h4h: refuses the login when the backend answers AUTH with ${reply}`, async () => {
      const peer = await refusingPeer('454 4.7.0 TLS not available', reply)
      try {
        assert.equal(await proxyAuth([`127.0.0.1:${peer.port}`], 'u', 'p', log, 'none'), false)
        assert.ok(
          peer.lines.some((l) => l.startsWith('AUTH')),
          'AUTH reached the backend',
        )
      } finally {
        await peer.close()
      }
    })
  }

  it('GHSA-38fg-fv8x-3f8p: STARTTLS comes first when the backend lists AUTH first or starttls in lower case', async () => {
    const peer = await refusingPeer(
      '454 4.7.0 TLS not available',
      '235 2.7.0 ok',
      '250-p\r\n250-AUTH PLAIN\r\n250 starttls\r\n',
    )
    try {
      assert.equal(await proxyAuth([`127.0.0.1:${peer.port}`], 'u', 'p', log, 'opportunistic'), false)
      assert.ok(peer.lines.includes('STARTTLS'))
      assert.ok(!peer.lines.some((l) => l.startsWith('AUTH')), 'no AUTH in cleartext')
    } finally {
      await peer.close()
    }
  })

  it('reads tls=, then the deprecated enable_tls, else verified', () => {
    assert.equal(tlsMode(), 'verified')
    assert.equal(tlsMode({ tls: 'bogus' }), 'verified')
    assert.equal(tlsMode({ tls: 'none', enable_tls: 'true' }), 'none')
    assert.equal(tlsMode({ enable_tls: 'true' }), 'opportunistic')
    assert.equal(tlsMode({ enable_tls: 'false' }), 'none')
    // v3's yes/no words, as smtp_forward and every other v3 boolean reads them
    assert.equal(tlsMode({ enable_tls: 'enabled' }), 'opportunistic')
    assert.equal(tlsMode({ enable_tls: 'OK' }), 'opportunistic')
  })

  // v3 #3676: an opportunistic STARTTLS refusal no longer rejects the message
  it('goes on in cleartext when the peer refuses STARTTLS, without AUTH; required defers', async () => {
    const peer = await refusingPeer('454 4.7.0 TLS not available')
    try {
      const route = { host: '127.0.0.1', port: peer.port, tls: 'opportunistic' as const, enable_outbound: false }
      const cfg = (force: string[]) =>
        ({
          main: { ...route, auth_user: '', auth_pass: '', connect_timeout: 5 },
          tls: { rejectUnauthorized: false, no_tls_hosts: hostList([]), force_tls_hosts: hostList(force) },
          routes: new Map(),
        }) as never
      const open = (force: string[], user = '') =>
        openDownstream(cfg(force), { ...route, auth_user: user, auth_pass: 'p' }, { helo: 'h', log })
      const client = await open([])
      assert.ok(client instanceof SmtpClient)
      await client.quit()
      assert.deepEqual(await open(['127.0.0.1']), {
        ok: false,
        temporary: true,
        reply: { code: 451, enhanced: '4.7.4', lines: ['127.0.0.1 refused STARTTLS'] },
      })
      const authed = (await open([], 'u')) as { ok: boolean; reply: { code: number } }
      assert.deepEqual([authed.ok, authed.reply.code], [false, 451])
      assert.ok(!peer.lines.some((l) => l.startsWith('AUTH')), 'no AUTH in cleartext')
      assert.equal(await proxyAuth([`127.0.0.1:${peer.port}`], 'u', 'p', log, 'opportunistic'), false)
    } finally {
      await peer.close()
    }
  })
})
