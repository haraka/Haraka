import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { after, describe, it } from 'node:test'
import { createLogger, textSink } from '@haraka/core'
import { waitFor } from '@haraka/testing'
import { DEFAULT_MAX_BODY, matchMount, type RunningHttp, startHttp } from '../src/http.ts'
import type { HttpMount } from '../src/service.ts'

const lines: string[] = []
const log = createLogger({ sinks: [textSink((l) => void lines.push(l))], level: 'info' }, { scope: 'boot' })

/** Bytes each mount's handler managed to read, by prefix. */
const read = new Map<string, number>()
const reader = (prefix: string, maxBodyBytes?: number): HttpMount => ({
  prefix,
  auth: 'none',
  ...(maxBodyBytes !== undefined && { maxBodyBytes }),
  async handle(request) {
    const body = await request.arrayBuffer()
    read.set(prefix, body.byteLength)
    return new Response(`read ${body.byteLength}\n`)
  },
})

/** A POST with `chunks` sent chunked (no Content-Length) or with an honest Content-Length. */
function post(
  port: number,
  path: string,
  chunks: Buffer[],
  chunked: boolean,
): Promise<{ status: number | null; body: string }> {
  return new Promise((resolve) => {
    const total = chunks.reduce((n, c) => n + c.length, 0)
    const req = http.request({
      port,
      host: '127.0.0.1',
      path,
      method: 'POST',
      headers: chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': String(total) },
    })
    req.on('response', (res) => {
      let body = ''
      res.on('data', (d: Buffer) => {
        body += d.toString()
      })
      res.on('close', () => resolve({ status: res.statusCode ?? null, body }))
    })
    // EPIPE/reset before a response: the listener answered and closed while the client was still writing
    req.on('error', () => resolve({ status: null, body: '' }))
    for (const c of chunks) req.write(c)
    req.end()
  })
}

describe('HTTP request body limits (every mount)', () => {
  let server: RunningHttp
  after(() => server?.close())

  it('answers 413 to a Content-Length over the limit without calling the mount', async () => {
    server = await startHttp({
      host: '127.0.0.1',
      port: 0,
      mounts: () => [reader('/small'), reader('/big', 4 * DEFAULT_MAX_BODY), reader('/tiny', 10)],
      authorize: async () => null,
      log,
    })
    const r = await post(server.port, '/small', [Buffer.alloc(DEFAULT_MAX_BODY + 1)], false)
    assert.ok(r.status === 413 || r.status === null, `status ${r.status}`)
    assert.equal(read.has('/small'), false)
    assert.equal((await post(server.port, '/tiny', [Buffer.alloc(11)], false)).status, 413)
    assert.deepEqual(await post(server.port, '/small', [Buffer.alloc(DEFAULT_MAX_BODY)], false), {
      status: 200,
      body: `read ${DEFAULT_MAX_BODY}\n`,
    })
    assert.equal((await post(server.port, '/big', [Buffer.alloc(2 * DEFAULT_MAX_BODY)], false)).status, 200)
  })

  it('stops a chunked body at the limit, so a mount never buffers more', async () => {
    read.clear()
    const chunks = Array.from({ length: 40 }, () => Buffer.alloc(64 * 1024))
    const r = await post(server.port, '/small', chunks, true)
    assert.ok(r.status === 413 || r.status === null, `status ${r.status}`)
    assert.equal(read.has('/small'), false)
    const t = await post(server.port, '/tiny', [Buffer.from('0123456789'), Buffer.from('x')], true)
    assert.ok(t.status === 413 || t.status === null, `status ${t.status}`)
    assert.equal(
      (await post(server.port, '/tiny', [Buffer.from('01234'), Buffer.from('56789')], true)).body,
      'read 10\n',
    )
    assert.ok(lines.some((l) => /request body over \d+ bytes/.test(l)))
  })
})

describe('HTTP connection caps', () => {
  it('closes a connection over max_connections_per_ip, and accepts again once one closes', async () => {
    const server = await startHttp({
      host: '127.0.0.1',
      port: 0,
      mounts: () => [reader('/r')],
      authorize: async () => null,
      log,
      maxConnectionsPerIp: 2,
      maxConnections: 100,
    })
    const open = () =>
      new Promise<net.Socket>((resolve) => {
        const s = net.connect(server.port, '127.0.0.1', () => resolve(s))
      })
    const closed = (s: net.Socket) => new Promise((r) => s.once('close', r))
    const a = await open()
    const b = await open()
    const c = await open()
    await closed(c)
    assert.ok(lines.some((l) => l.includes('refused 127.0.0.1: 2 connections from 127.0.0.1 (max 2)')))
    a.destroy()
    // the server counts `a` out when it sees the close; until then a new connection is refused, counting nothing
    await waitFor(
      async () => (await post(server.port, '/r', [Buffer.from('ok')], false)).body === 'read 2\n',
      'a request served once a connection closed',
    )
    b.destroy()
    await server.close()
  })
})

describe('HTTP request-target and Host validation', () => {
  it('never lets a protocol-relative or foreign request-target spoof request.url origin, and answers 400 on bad Host', async () => {
    const seen: string[] = []
    const server = await startHttp({
      host: '127.0.0.1',
      port: 0,
      mounts: () => [
        {
          prefix: '/echo',
          auth: 'none',
          handle: async (req) => {
            seen.push(req.url)
            return new Response(new URL(req.url).origin)
          },
        },
      ],
      authorize: async () => null,
      log,
    })
    const sendRaw = (raw: string) =>
      new Promise<string>((resolve) => {
        const s = net.connect(server.port, '127.0.0.1', () => s.write(raw))
        let out = ''
        s.on('data', (c) => {
          out += c.toString()
        })
        s.on('end', () => resolve(out))
      })
    try {
      const dbl = await sendRaw(
        'GET //evil.example/echo HTTP/1.1\r\nHost: mail.example.test\r\nConnection: close\r\n\r\n',
      )
      assert.match(dbl, /^HTTP\/1\.1 404 /)
      const absForeign = await sendRaw(
        'GET http://evil.example/echo HTTP/1.1\r\nHost: mail.example.test\r\nConnection: close\r\n\r\n',
      )
      assert.match(absForeign, /^HTTP\/1\.1 400 /)
      const badHost = await sendRaw('GET /echo HTTP/1.1\r\nHost: bad host:1\r\nConnection: close\r\n\r\n')
      assert.match(badHost, /^HTTP\/1\.1 400 /)
      const absOwn = await sendRaw(
        'GET http://mail.example.test/echo HTTP/1.1\r\nHost: mail.example.test\r\nConnection: close\r\n\r\n',
      )
      assert.match(absOwn, /^HTTP\/1\.1 200 /)
      assert.equal(seen[0], 'http://mail.example.test/echo')
    } finally {
      await server.close()
    }
  })
})

describe('HTTP response bodies', () => {
  it('cancels a streamed body when the client leaves while the server waits for the socket to drain', async () => {
    let cancelled = false
    const server = await startHttp({
      host: '127.0.0.1',
      port: 0,
      mounts: () => [
        {
          prefix: '/stream',
          auth: 'none',
          handle: async () =>
            new Response(
              new ReadableStream({
                pull: (c) => c.enqueue(new Uint8Array(64 * 1024)),
                cancel: () => {
                  cancelled = true
                },
              }),
            ),
        },
      ],
      authorize: async () => null,
      log,
    })
    try {
      const s = net.connect(server.port, '127.0.0.1')
      await new Promise((resolve) => s.once('connect', resolve))
      s.write('GET /stream HTTP/1.1\r\nHost: x\r\n\r\n')
      await new Promise((resolve) => s.once('data', resolve))
      s.pause()
      await new Promise((resolve) => setTimeout(resolve, 200))
      s.destroy()
      await waitFor(() => cancelled, 'the body to be cancelled', { timeoutMs: 3000 })
    } finally {
      await server.close()
    }
  })
})

describe('HTTP routing', () => {
  const mount = (prefix: string, extra: Partial<HttpMount> = {}): HttpMount => ({
    prefix,
    auth: 'none',
    handle: async () => new Response(prefix),
    ...extra,
  })

  it('skips a mount scoped to other hosts, and prefers the earlier of equally long prefixes', () => {
    const site = mount('/', { hosts: ['site.test'] })
    const siteRoot = mount('/', { exact: true, hosts: ['site.test'] })
    const redirect = mount('/', { exact: true })
    const webmail = mount('/webmail')
    const mounts = [siteRoot, site, webmail, redirect]
    assert.equal(matchMount(mounts, '/', 'site.test'), siteRoot)
    assert.equal(matchMount(mounts, '/about', 'site.test'), site)
    assert.equal(matchMount(mounts, '/webmail/x', 'site.test'), webmail)
    assert.equal(matchMount(mounts, '/', 'mail.test'), redirect)
    assert.equal(matchMount(mounts, '/about', 'mail.test'), undefined)
    assert.equal(matchMount(mounts, '/'), redirect)
  })
})
