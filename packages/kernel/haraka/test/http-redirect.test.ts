import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createLogger, textSink } from '@haraka/core'
import { createServer } from '../src/create-server.ts'
import { type RunningHttp, startHttp } from '../src/http.ts'
import type { Server } from '../src/server.ts'
import type { HttpMount } from '../src/service.ts'
import { recordSink, tlsCert, tlsKey } from './support.ts'

const log = createLogger({ sinks: [textSink(() => undefined)], level: 'info' }, { scope: 'boot' })

function get(port: number, target: string, host: string) {
  return new Promise<{ status: number; location: string | undefined; body: string }>((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: target, headers: { host }, agent: false }, (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (d: string) => {
          body += d
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, location: res.headers.location, body }))
      })
      .on('error', reject)
  })
}

describe('plain-HTTP redirect listener', () => {
  let server: RunningHttp
  const mounts: HttpMount[] = [
    { prefix: '/.well-known/acme-challenge', auth: 'none', plain: true, handle: async () => new Response('token') },
    { prefix: '/', auth: 'none', handle: async () => new Response('site') },
    {
      prefix: '/jmap/ws',
      auth: 'none',
      handle: async () => new Response(null, { status: 426 }),
      upgrade: (_req, socket) => void socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n'),
    },
  ]
  const start = (port: number) =>
    startHttp({
      host: '127.0.0.1',
      port: 0,
      mounts: () => mounts,
      authorize: async () => null,
      log,
      redirect: { port, host: (h) => (h === 'www.site.test' ? 'site.test' : h) },
    })
  before(async () => {
    server = await start(443)
  })
  after(() => server?.close())

  it('redirects every request to https on the same host, path and query', async () => {
    const r = await get(server.port, '/guides/dns?x=1', 'mail.test')
    assert.equal(r.status, 301)
    assert.equal(r.location, 'https://mail.test/guides/dns?x=1')
    assert.equal((await get(server.port, '/', 'mail.test:80')).location, 'https://mail.test/')
    assert.equal((await get(server.port, '/', '[::1]')).location, 'https://[::1]/')
  })

  it('applies the canonical host', async () => {
    assert.equal((await get(server.port, '/a', 'www.site.test')).location, 'https://site.test/a')
  })

  it('keeps a protocol-relative path on the request host', async () => {
    const r = await get(server.port, '//evil.example/phish', 'mail.test')
    assert.equal(r.status, 301)
    assert.equal(new URL(r.location as string).host, 'mail.test')
    assert.equal((await get(server.port, 'http://evil.example/phish', 'mail.test')).status, 400)
  })

  it('serves the mounts marked plain, such as ACME HTTP-01', async () => {
    assert.deepEqual(await get(server.port, '/.well-known/acme-challenge/abc', 'mail.test'), {
      status: 200,
      location: undefined,
      body: 'token',
    })
  })

  it('names the https port unless it is 443', async () => {
    const other = await start(8443)
    try {
      assert.equal((await get(other.port, '/x', 'mail.test:8080')).location, 'https://mail.test:8443/x')
    } finally {
      await other.close()
    }
  })

  it('refuses an upgrade to a mount that is not plain', async () => {
    const socket = net.connect(server.port, '127.0.0.1')
    let reply = ''
    socket.on('data', (d: Buffer) => {
      reply += d.toString()
    })
    socket.write('GET /jmap/ws HTTP/1.1\r\nHost: mail.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    await new Promise((resolve) => socket.once('close', resolve))
    assert.match(reply, /^HTTP\/1\.1 404 /)
  })
})

describe('plain-HTTP redirect listener in the server', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'http-redirect-'))
  const cfg = path.join(root, 'config')
  const servers: Server[] = []
  const boot = async (httpIni: string) => {
    fs.writeFileSync(path.join(cfg, 'http.ini'), httpIni)
    const server = await createServer({ config: { dir: cfg }, log: { sinks: [recordSink()] } })
    servers.push(server)
    await server.listen()
    return server
  }
  const main = '[main]\nhost=127.0.0.1\nport=0\ntls=true\n'
  const site = '[static]\nroot=site\nhosts=site.test,www.site.test\ncanonical_host=site.test\n'

  before(() => {
    fs.mkdirSync(cfg)
    fs.mkdirSync(path.join(root, 'site'))
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"http-redirect-test","type":"module"}')
    fs.writeFileSync(
      path.join(root, 'acme.ts'),
      "export const service = () => ({ name: 'acme', http: [{ prefix: '/.well-known/acme-challenge', auth: 'none', plain: true, handle: async () => new Response('token') }] })\n",
    )
    fs.writeFileSync(path.join(cfg, 'services'), `${path.join(root, 'acme.ts')}\n`)
    fs.writeFileSync(path.join(cfg, 'me'), 'mail.test\n')
    fs.writeFileSync(path.join(cfg, 'log.ini'), '[main]\nlevel=warn\n')
    fs.writeFileSync(path.join(cfg, 'tls_key.pem'), tlsKey)
    fs.writeFileSync(path.join(cfg, 'tls_cert.pem'), tlsCert)
  })
  after(async () => {
    for (const s of servers) await s.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('redirects to the https listener, applies the canonical host and serves ACME challenges', async () => {
    const server = await boot(`${main}${site}[redirect]\nenabled=true\nport=0\n`)
    const plain = server.httpRedirect?.port as number
    const https = server.http?.port as number
    assert.equal((await get(plain, '/a?b=1', 'www.site.test')).location, `https://site.test:${https}/a?b=1`)
    assert.equal((await get(plain, '/webmail/', 'mail.test')).location, `https://mail.test:${https}/webmail/`)
    assert.equal((await get(plain, '/.well-known/acme-challenge/t', 'site.test')).body, 'token')
  })

  it('is on by default for a site served over TLS, and off otherwise', async () => {
    assert.notEqual((await boot(`${main}${site}[redirect]\nport=0\n`)).httpRedirect, null)
    assert.equal((await boot(`${main}[redirect]\nport=0\n`)).httpRedirect, null)
    assert.equal((await boot(`[main]\nhost=127.0.0.1\nport=0\n${site}[redirect]\nport=0\n`)).httpRedirect, null)
    assert.equal((await boot(`${main}${site}[redirect]\nenabled=false\n`)).httpRedirect, null)
  })
})
