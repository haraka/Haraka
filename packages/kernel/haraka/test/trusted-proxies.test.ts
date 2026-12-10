import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import { createServer } from 'haraka-suite'
import type { LogRecord, Server } from '../src/index.ts'
import { clientAddress, type ProxyTrust, proxyTrust } from '../src/client-address.ts'

// One place decides the client address of an HTTP request, and proxy headers count only from trusted
// proxies, read right to left.
const xff = proxyTrust(['127.0.0.1', '10.0.0.0/8'], 'x-forwarded-for') as ProxyTrust
const fwd = proxyTrust(['127.0.0.1', '10.0.0.0/8'], 'forwarded') as ProxyTrust
const h = (headers: Record<string, string>) =>
  Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [v]])) as Record<string, string[]>

describe('clientAddress', () => {
  test('without trusted proxies every proxy header is ignored', () => {
    assert.equal(proxyTrust([], 'x-forwarded-for'), null)
    const headers = h({ 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https', forwarded: 'for=203.0.113.9' })
    assert.deepEqual(clientAddress('127.0.0.1', false, headers, null), { ip: '127.0.0.1', secure: false })
  })

  test('an untrusted peer cannot name another client', () => {
    const headers = h({ 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' })
    assert.deepEqual(clientAddress('198.51.100.7', false, headers, xff), { ip: '198.51.100.7', secure: false })
    assert.deepEqual(clientAddress('198.51.100.7', true, h({ forwarded: 'for=203.0.113.9' }), fwd), {
      ip: '198.51.100.7',
      secure: true,
    })
  })

  test('a trusted proxy names the client and the scheme it used', () => {
    const headers = h({ 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' })
    assert.deepEqual(clientAddress('127.0.0.1', false, headers, xff), { ip: '203.0.113.9', secure: true })
    assert.deepEqual(clientAddress('::ffff:127.0.0.1', false, headers, xff), { ip: '203.0.113.9', secure: true })
    assert.deepEqual(clientAddress('::ffff:7f00:1', false, h({ 'x-forwarded-for': '::ffff:cb00:7109' }), xff), {
      ip: '203.0.113.9',
      secure: false,
    })
    assert.deepEqual(clientAddress('127.0.0.1', true, h({ 'x-forwarded-for': '203.0.113.9:4711' }), xff), {
      ip: '203.0.113.9',
      secure: true,
    })
    assert.deepEqual(clientAddress('127.0.0.1', false, h({ 'x-forwarded-for': '[2001:db8::9]:4711' }), xff), {
      ip: '2001:db8::9',
      secure: false,
    })
  })

  test('entries a client wrote itself are never reached: the rightmost untrusted hop is the client', () => {
    const spoofed = h({ 'x-forwarded-for': '10.0.0.5, 6.6.6.6, 203.0.113.9' })
    assert.equal(clientAddress('127.0.0.1', false, spoofed, xff).ip, '203.0.113.9')
    // the same header in two lines, as some proxies append it
    const lines = { 'x-forwarded-for': ['10.0.0.5', '203.0.113.9'] }
    assert.equal(clientAddress('127.0.0.1', false, lines, xff).ip, '203.0.113.9')
  })

  test('a chain of trusted proxies is walked; an untrusted hop in it ends the walk', () => {
    assert.equal(
      clientAddress('127.0.0.1', false, h({ 'x-forwarded-for': '203.0.113.9, 10.1.1.1' }), xff).ip,
      '203.0.113.9',
    )
    assert.equal(
      clientAddress('127.0.0.1', false, h({ 'x-forwarded-for': '203.0.113.9, 198.51.100.7, 10.1.1.1' }), xff).ip,
      '198.51.100.7',
    )
    assert.equal(clientAddress('127.0.0.1', false, h({ 'x-forwarded-for': '10.0.0.2' }), xff).ip, '10.0.0.2')
  })

  test('a malformed or hidden hop stops at the last trusted proxy', () => {
    for (const value of ['garbage', '', '203.0.113.9, nonsense', '203.0.113.9, 10.0.0.1, unknown'])
      assert.equal(clientAddress('127.0.0.1', false, h({ 'x-forwarded-for': value }), xff).ip, '127.0.0.1')
    assert.equal(
      clientAddress('127.0.0.1', false, h({ 'x-forwarded-for': '203.0.113.9, nonsense, 10.0.0.1' }), xff).ip,
      '10.0.0.1',
    )
    assert.equal(clientAddress('127.0.0.1', false, {}, xff).ip, '127.0.0.1')
    assert.equal(clientAddress('127.0.0.1', false, h({ forwarded: 'for=_hidden' }), fwd).ip, '127.0.0.1')
    assert.equal(clientAddress('127.0.0.1', false, h({ forwarded: 'for=unknown;proto=https' }), fwd).ip, '127.0.0.1')
  })

  test('X-Forwarded-Proto lines up from the right with the hops', () => {
    const headers = h({ 'x-forwarded-for': '203.0.113.9, 10.1.1.1', 'x-forwarded-proto': 'https, http' })
    assert.deepEqual(clientAddress('127.0.0.1', false, headers, xff), { ip: '203.0.113.9', secure: true })
    const inner = h({ 'x-forwarded-for': '203.0.113.9, 10.1.1.1', 'x-forwarded-proto': 'http, https' })
    assert.deepEqual(clientAddress('127.0.0.1', false, inner, xff), { ip: '203.0.113.9', secure: false })
  })

  test('RFC 7239 Forwarded, and only the configured header counts', () => {
    const forwarded = h({
      forwarded: 'for=6.6.6.6, for=192.0.2.60;proto=http;by=203.0.113.43, for="[2001:db8:cafe::17]:4711";proto=https',
    })
    assert.deepEqual(clientAddress('10.2.2.2', false, forwarded, fwd), { ip: '2001:db8:cafe::17', secure: true })
    assert.equal(clientAddress('10.2.2.2', false, forwarded, xff).ip, '10.2.2.2', 'Forwarded is ignored in xff mode')
    const both = h({ forwarded: 'for=192.0.2.60', 'x-forwarded-for': '6.6.6.6' })
    assert.equal(clientAddress('10.2.2.2', false, both, fwd).ip, '192.0.2.60', 'X-Forwarded-For is ignored')
    assert.deepEqual(clientAddress('10.2.2.2', true, h({ forwarded: 'For="192.0.2.60:80"' }), fwd), {
      ip: '192.0.2.60',
      secure: true,
    })
    const trustedV6 = proxyTrust(['::1', 'fd00::/8'], 'forwarded') as ProxyTrust
    assert.equal(clientAddress('::1', false, h({ forwarded: 'for=192.0.2.60' }), trustedV6).ip, '192.0.2.60')
  })
})

// The composed server: auth throttling, bans and the access log see the client a trusted proxy names.
describe('behind a trusted proxy', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-trusted-proxies-'))
  const records: LogRecord[] = []
  let server: Server
  let port = 0
  before(async () => {
    const accounts = path.join(tmp, 'accounts.json')
    fs.writeFileSync(
      accounts,
      JSON.stringify({ accounts: [{ login: 'alice@suite.test', password: 'alice-password' }] }),
    )
    server = await createServer({
      config: {
        services: ['@haraka/auth', 'store', '@haraka/jmap'],
        me: 'mail.suite.test',
        ban: { main: { allowlist: ['192.0.2.0/24'], ip_threshold: 3 } },
        http: {
          main: {
            host: '127.0.0.1',
            port: 0,
            access_log: true,
            trusted_proxies: ['127.0.0.1'],
            max_connections_per_ip: 1,
          },
        },
        store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
        auth: {
          main: { scrypt_cost: 10, scram_iterations: 4096 },
          directory: { path: path.join(tmp, 'directory.sqlite') },
          bootstrap: { accounts },
        },
      },
      log: { sinks: [{ format: 'json', write: (r) => records.push(r) }] },
    })
    await server.listen()
    port = server.http?.port as number
  })
  after(async () => {
    await server?.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const get = (headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: '/jmap/session', headers }, (res) => {
          res.resume()
          res.on('end', () => resolve(res.statusCode as number))
        })
        .on('error', reject)
    })
  const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`
  const via = (client: string, authorization: string) => ({
    'x-forwarded-for': client,
    'x-forwarded-proto': 'https',
    authorization,
  })

  test('guesses ban the client the proxy names, not the proxy', async () => {
    const right = basic('alice@suite.test', 'alice-password')
    assert.equal(
      await get({ 'x-forwarded-for': '203.0.113.11', authorization: right }),
      401,
      'a password over plain HTTP from a non-loopback client',
    )
    for (let i = 0; i < 3; i++) assert.equal(await get(via('203.0.113.9', basic(`nobody${i}@suite.test`, 'x'))), 401)
    assert.ok(records.some((r) => /ban: banned 203\.0\.113\.9\b/.test(r.msg)))
    assert.ok(!records.some((r) => /ban: banned 127\.0\.0\.1\b/.test(r.msg)))
    assert.equal(await get(via('203.0.113.9', right)), 401, 'the banned client')
    assert.equal(await get(via('6.6.6.6, 203.0.113.9', right)), 401, 'cannot escape the ban by prepending an address')
    assert.equal(await get(via('203.0.113.10', right)), 200, 'other clients behind the same proxy; TLS at the proxy')
    assert.ok(
      records.some((r) => /GET \/jmap\/session 200 .*ip=203\.0\.113\.10$/.test(r.msg)),
      'the access log',
    )
  })

  test('a trusted proxy is not held to the per-address connection cap', async () => {
    const open = (): Promise<net.Socket> =>
      new Promise((resolve, reject) => {
        const s = net.connect(port, '127.0.0.1', () => resolve(s))
        s.on('error', reject)
      })
    const a = await open()
    const b = await open()
    const answer = (s: net.Socket) =>
      new Promise<string>((resolve) => {
        let buf = ''
        s.on('data', (d) => {
          buf += d
          if (buf.includes('\r\n\r\n')) resolve(buf.slice(0, 12))
        })
        s.write('GET /jmap/session HTTP/1.1\r\nhost: x\r\nx-forwarded-for: 203.0.113.20\r\n\r\n')
      })
    assert.deepEqual(await Promise.all([answer(a), answer(b)]), ['HTTP/1.1 401', 'HTTP/1.1 401'])
    a.destroy()
    b.destroy()
  })
})
