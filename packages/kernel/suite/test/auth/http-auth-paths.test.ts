import assert from 'node:assert/strict'
import fs from 'node:fs'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { after, before, describe, test } from 'node:test'
import type { LogRecord, Server } from 'haraka'
import { createServer } from 'haraka-suite'

// The HTTP auth paths of a composed server over TLS: JMAP's HTTP Basic and its WebSocket upgrade
//. 127.0.0.1 is not allowlisted here, so auto-ban counts it.
const fixtures = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'test', 'fixtures', 'tls')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-auth-http-paths-'))
const records: LogRecord[] = []
const THRESHOLD = 3
let server: Server
let port = 0

before(async () => {
  const accounts = path.join(tmp, 'accounts.json')
  fs.writeFileSync(
    accounts,
    JSON.stringify({
      accounts: [
        { login: 'alice@suite.test', password: 'alice-password' },
        { login: 'bob@suite.test', password: 'bob-password' },
      ],
    }),
  )
  server = await createServer({
    config: {
      services: ['@haraka/auth', 'store', '@haraka/jmap'],
      me: 'mail.suite.test',
      ban: { main: { allowlist: ['192.0.2.0/24'], ip_threshold: THRESHOLD } },
      tls: {
        main: {
          key: fs.readFileSync(path.join(fixtures, 'key.pem'), 'utf8'),
          cert: fs.readFileSync(path.join(fixtures, 'cert.pem'), 'utf8'),
        },
      },
      http: { main: { host: '127.0.0.1', port: 0, tls: true } },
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

/** One HTTPS request to the server (self-signed test certificate). */
function request(
  method: string,
  pathname: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { host: '127.0.0.1', port, method, path: pathname, headers, rejectUnauthorized: false },
      (res) => {
        let text = ''
        res.on('data', (d) => (text += d))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }))
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

const basic = (u: string, p: string) => ({ authorization: `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}` })

/** A WebSocket handshake (RFC 6455 §4.1) to /jmap/ws; resolves with the status line. */
function upgrade(headers: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
      const lines = [
        'GET /jmap/ws HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Protocol: jmap',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
      ]
      socket.write(`${lines.join('\r\n')}\r\n\r\n`)
    })
    socket.once('data', (d) => {
      resolve(d.toString().split('\r\n')[0] as string)
      socket.destroy()
    })
    socket.once('error', reject)
  })
}

describe('JMAP over WebSocket with the session cookie', () => {
  test('a cross-origin page cannot open the channel; the own origin can', async () => {
    const origin = `https://127.0.0.1:${port}`
    const login = await request(
      'POST',
      '/auth/login',
      { 'content-type': 'application/json', origin },
      JSON.stringify({ username: 'alice@suite.test', password: 'alice-password' }),
    )
    assert.equal(login.status, 200)
    const cookie = String(login.headers['set-cookie']).split(';')[0] as string
    assert.match(await upgrade({ cookie, origin }), / 101 /)
    // a sibling subdomain is same-site, so a SameSite=Strict cookie still goes with its handshake
    assert.match(await upgrade({ cookie, origin: 'https://evil.suite.test' }), / 40[13] /)
    assert.match(await upgrade({ cookie }), / 101 /, 'no Origin: not a browser')
  })
})

describe('operator routes', () => {
  test('a loopback peer needs the admin token like any other', async () => {
    for (const headers of [{}, { 'X-Forwarded-For': '203.0.113.9' }] as Record<string, string>[])
      assert.equal((await request('GET', '/api/v1/explain/nothing', headers)).status, 401)
    const auth = { authorization: `Bearer ${server.adminToken}` }
    assert.equal((await request('GET', '/api/v1/explain/nothing', auth)).status, 404, 'allowed, nothing to explain')
  })
})

// last: it bans 127.0.0.1
describe('JMAP HTTP Basic counts failures by the client IP', () => {
  test('a password guesser is banned; before the fix every JMAP guess had an empty IP', async () => {
    assert.equal((await request('GET', '/jmap/session', basic('bob@suite.test', 'bob-password'))).status, 200)
    for (let i = 0; i < THRESHOLD; i++)
      assert.equal((await request('GET', '/jmap/session', basic(`nobody${i}@suite.test`, 'guess'))).status, 401)
    const after = await request('GET', '/jmap/session', basic('alice@suite.test', 'alice-password'))
    assert.equal(after.status, 401, 'the banned address cannot log in, even with the right password')
    assert.ok(records.some((r) => /ban: banned 127\.0\.0\.1/.test(r.msg)))
  })
})
