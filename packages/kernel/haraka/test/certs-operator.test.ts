import assert from 'node:assert/strict'
import { generateKeyPairSync, X509Certificate } from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { after, before, describe, it } from 'node:test'
import { definePlugin } from 'haraka'
import { createServer, suite } from 'haraka-suite'
import { main } from '../src/cli.ts'
import type { Server } from '../src/server.ts'
import { memoryQueue, tlsCert, tlsKey } from './support.ts'

// Server-side pieces s-admin's packages rely on: certificate stores with live swap (ACME), operator routes for s-auth
// web sessions with the operator role, dkim_sign keys relative to the config directory, `haraka quickstart`.
const fixtures = path.join(import.meta.dirname, '..', '..', '..', '..', 'conformance', 'outbound', 'fixtures')
const pem = (f: string) => fs.readFileSync(path.join(fixtures, f), 'utf8')
const fingerprint = (cert: string | Buffer) => new X509Certificate(cert).fingerprint256

const CERT_SERVICE = `
let current = { key: process.env.CERT_A_KEY, cert: process.env.CERT_A }
const listeners = new Set()
globalThis.swapCertificate = (next) => {
  current = next
  for (const l of listeners) l(['mx.example.test'])
}
export const service = () => ({
  name: 'certs',
  certStores: [
    {
      name: 'test',
      lookup: async (name) => {
        if (name === 'broken.example.test') throw new Error('store down')
        return name === 'mx.example.test' ? { ...current, names: [name], notAfter: Date.now() + 1e9 } : null
      },
      watch: (onChange) => listeners.add(onChange),
    },
  ],
})
`

const relayAll = definePlugin({
  name: 'relay_all',
  hooks: {
    mail(ctx) {
      ctx.session.setRelaying(true)
    },
  },
})

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-s-admin-server-'))
const conf = path.join(tmp, 'config')
const queue = memoryQueue()
let server: Server

before(async () => {
  fs.mkdirSync(path.join(conf, 'dkim', 'example.test'), { recursive: true })
  fs.writeFileSync(path.join(tmp, 'certs.ts'), CERT_SERVICE)
  process.env.CERT_A = pem('mx.pem')
  process.env.CERT_A_KEY = pem('mx.key')
  const files: Record<string, string | Buffer> = {
    me: 'mx.test\n',
    services: `@haraka/auth\nsmtp\n${path.join(tmp, 'certs.ts')}\n`,
    plugins: 'relay_all\ndkim_sign\n',
    'smtp.ini':
      '[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n\n[listener:submissions]\nhost=127.0.0.1\nport=0\ntls=implicit\n',
    'http.ini': '[main]\nhost=127.0.0.1\nport=0\ntls=true\n\n[admin]\ntoken=the-admin-token\n',
    'auth.ini': `[main]\nscrypt_cost=10\nscram_iterations=4096\n[directory]\npath=${path.join(tmp, 'directory.sqlite')}\n[bootstrap]\noperator=root@example.test\npassword=root-password-1\n`,
    'tls_key.pem': tlsKey,
    'tls_cert.pem': tlsCert,
    'dkim/example.test/sel.pem': generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }) as string,
  }
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(conf, name), content)
  server = await createServer({
    config: { dir: conf },
    plugins: [relayAll],
    queue,
    log: { sinks: [{ format: 'json', write: () => {} }] },
  })
  await server.listen()
})
after(async () => {
  await server?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
  delete process.env.CERT_A
  delete process.env.CERT_A_KEY
})

const port = (name: string) => server.listeners.find((l) => l.name === name)?.port as number

function smtpsCertificate(servername?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = tls.connect(
      {
        host: '127.0.0.1',
        port: port('submissions'),
        rejectUnauthorized: false,
        ...(servername ? { servername } : {}),
      },
      () => {
        resolve(s.getPeerX509Certificate()?.fingerprint256 as string)
        s.destroy()
      },
    )
    s.on('error', reject)
  })
}

function request(
  method: string,
  p: string,
  headers: Record<string, string> = {},
  body?: string,
  servername = 'mx.test',
): Promise<{ status: number; body: string; fingerprint: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port: server.http?.port,
        path: p,
        method,
        headers,
        rejectUnauthorized: false,
        servername,
        agent: false,
      },
      (res) => {
        const peer = (res.socket as tls.TLSSocket).getPeerX509Certificate()?.fingerprint256 as string
        let text = ''
        res.on('data', (c) => {
          text += c
        })
        res.on('end', () =>
          resolve({
            status: res.statusCode as number,
            body: text,
            fingerprint: peer,
            headers: res.headers,
          }),
        )
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

describe('certificate stores', () => {
  it('SMTP and HTTPS answer SNI from the service cert store, tls.ini otherwise, and swap on watch', async () => {
    assert.equal(await smtpsCertificate('mx.example.test'), fingerprint(pem('mx.pem')))
    assert.equal(await smtpsCertificate('other.test'), fingerprint(tlsCert))
    assert.equal(await smtpsCertificate(), fingerprint(tlsCert))
    assert.equal(
      (await request('GET', '/api/v1/livez', {}, undefined, 'mx.example.test')).fingerprint,
      fingerprint(pem('mx.pem')),
    )
    assert.equal((await request('GET', '/api/v1/livez')).fingerprint, fingerprint(tlsCert))
    const broken = await request('GET', '/api/v1/livez', {}, undefined, 'broken.example.test')
    assert.equal(broken.fingerprint, fingerprint(tlsCert))
    ;(globalThis as unknown as { swapCertificate(c: unknown): void }).swapCertificate({
      key: pem('self.key'),
      cert: pem('self.pem'),
    })
    assert.equal(await smtpsCertificate('mx.example.test'), fingerprint(pem('self.pem')))
    assert.equal(
      (await request('GET', '/api/v1/livez', {}, undefined, 'mx.example.test')).fingerprint,
      fingerprint(pem('self.pem')),
    )
  })
})

describe('operator routes', () => {
  const token = async (username: string, password: string) => {
    const r = await request(
      'POST',
      '/auth/token',
      { 'content-type': 'application/json' },
      JSON.stringify({ username, password }),
    )
    assert.equal(r.status, 200, r.body)
    return (JSON.parse(r.body) as { access_token: string }).access_token
  }

  it('accept the admin token or an operator web session; refuse other users and missing CSRF', async () => {
    assert.equal((await request('GET', '/api/v1/queue/stats')).status, 401)
    assert.equal((await request('GET', '/api/v1/queue/stats', { authorization: 'Bearer the-admin-token' })).status, 200)
    const root = await token('root@example.test', 'root-password-1')
    assert.equal((await request('GET', '/api/v1/queue/stats', { authorization: `Bearer ${root}` })).status, 200)
    const created = await request(
      'POST',
      '/api/v1/directory/principals',
      { authorization: `Bearer ${root}`, 'content-type': 'application/json' },
      JSON.stringify({ name: 'user@example.test', emails: ['user@example.test'], password: 'user-password-1' }),
    )
    assert.equal(created.status, 201, created.body)
    const user = await token('user@example.test', 'user-password-1')
    assert.equal((await request('GET', '/api/v1/queue/stats', { authorization: `Bearer ${user}` })).status, 403)
    assert.equal((await request('GET', '/api/v1/queue/stats', { authorization: 'Bearer wrong' })).status, 401)

    const origin = `https://127.0.0.1:${server.http?.port}`
    const login = await request(
      'POST',
      '/auth/login',
      { 'content-type': 'application/json', origin, host: `127.0.0.1:${server.http?.port}` },
      JSON.stringify({ username: 'root@example.test', password: 'root-password-1' }),
    )
    assert.equal(login.status, 200, login.body)
    const cookie = String((login.headers['set-cookie'] as string[])[0]).split(';')[0] as string
    const { csrfToken } = JSON.parse(login.body) as { csrfToken: string }
    const host = `127.0.0.1:${server.http?.port}`
    assert.equal((await request('GET', '/api/v1/queue/stats', { cookie, host })).status, 200)
    assert.equal((await request('POST', '/api/v1/queue/retry', { cookie, host, origin })).status, 403)
    assert.equal(
      (await request('POST', '/api/v1/queue/retry', { cookie, host, origin, 'x-csrf-token': csrfToken })).status,
      200,
    )
  })
})

describe('dkim_sign', () => {
  it('reads keys from <config>/dkim whatever the working directory', async () => {
    assert.notEqual(process.cwd(), conf)
    const c = server.inject('mx', { ip: '192.0.2.10', port: 1 })
    const say = async (line: string) => {
      c.write(`${line}\r\n`)
      return (await c.read()).toString()
    }
    await c.read()
    await say('EHLO client.test')
    await say('MAIL FROM:<alice@example.test>')
    assert.match(await say('RCPT TO:<bob@far.test>'), /^250 /)
    assert.match(await say('DATA'), /^354 /)
    assert.match(
      await say('From: Alice <alice@example.test>\r\nTo: bob@far.test\r\nSubject: signed\r\n\r\nhello\r\n.'),
      /^250 /,
    )
    await c.end()
    const out = [...queue.items.values()].find((x) => x.item.destination.domain === 'far.test')
    assert.match(out?.body.toString() ?? '', /^DKIM-Signature: .*d=example\.test; .*s=sel;/ms)
  })
})

describe('haraka quickstart', () => {
  it("dispatches to the quickstart bundle through haraka-suite's commands", async () => {
    let out = ''
    const code = await main(
      ['quickstart', '--help'],
      {
        out: (t) => {
          out += t
        },
        err: () => {},
        fetch,
      },
      [suite],
    )
    assert.equal(code, 0)
    assert.match(out, /usage: haraka quickstart <domain>/)
  })
})
