import assert from 'node:assert/strict'
import net from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import { createLogger, textSink } from '#core'
import { tmpDir, writeTree } from '../../../../test/support/tmp.ts'
import { createServer } from '../src/create-server.ts'
import { recordSink } from './support.ts'
import { waitFor } from '@haraka/testing'
import { type HttpListenerOptions, startHttp } from '../src/http.ts'
import type { HttpMount } from '../src/service.ts'

const log = createLogger({ sinks: [textSink(() => {})], level: 'info' }, { scope: 'boot' })

/** Reads the whole body, then answers with its length. */
const sink = (prefix: string, auth: HttpMount['auth'] = 'none'): HttpMount => ({
  prefix,
  auth,
  maxBodyBytes: 1 << 30,
  async handle(request) {
    if (auth === 'user' && request.headers.get('authorization') === null) return new Response('no\n', { status: 401 })
    const body = await request.arrayBuffer()
    return new Response(`read ${body.byteLength}\n`, { status: 201 })
  },
})

async function listen(extra: Partial<HttpListenerOptions> = {}) {
  return startHttp({
    host: '127.0.0.1',
    port: 0,
    mounts: () => [sink('/up'), sink('/dav', 'user')],
    authorize: async () => null,
    log,
    ...extra,
  })
}

const connect = (port: number) =>
  new Promise<net.Socket>((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => resolve(s))
  })

/** Everything the server wrote until it ends or `ms` pass. */
function collect(s: net.Socket) {
  const state = { socket: s, out: '', closed: false }
  s.on('data', (c) => {
    state.out += c.toString('latin1')
  })
  s.on('close', () => {
    state.closed = true
  })
  s.on('error', () => {})
  return state
}

describe('HTTP listener timeouts', () => {
  it('reports the limits in force: request timeout off, header and body idle limits on', async () => {
    const server = await listen()
    try {
      assert.deepEqual(server.timeouts, { requestMs: 0, headersMs: 60_000, bodyIdleMs: 120_000 })
    } finally {
      await server.close()
    }
  })

  it('serves an upload that outlasts the headers limit while its bytes keep arriving', async () => {
    const server = await listen({ timeouts: { headersMs: 600, bodyIdleMs: 600 } })
    try {
      const s = await connect(server.port)
      const seen = collect(s)
      s.write('PUT /up/f HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\n')
      for (let i = 0; i < 10; i++) {
        await sleep(250)
        s.write('x')
      }
      await waitFor(() => /^HTTP\/1\.1 201 /.test(seen.out), 'the upload to be accepted', { timeoutMs: 3000 })
      assert.match(seen.out, /read 10\n/)
      s.destroy()
    } finally {
      await server.close()
    }
  })

  it('drops a body that stalls, without an answer', async () => {
    const server = await listen({ timeouts: { bodyIdleMs: 300 } })
    try {
      const s = await connect(server.port)
      const seen = collect(s)
      s.write('PUT /up/f HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\nhalf')
      await waitFor(() => seen.closed, 'the stalled upload to be dropped', { timeoutMs: 3000 })
      assert.equal(seen.out, '')
    } finally {
      await server.close()
    }
  })

  it('does not count the time the mount takes before it reads the body as the client being idle', async () => {
    const slow: HttpMount = {
      prefix: '/slow',
      auth: 'none',
      async handle(request) {
        await sleep(600)
        return new Response(`read ${(await request.arrayBuffer()).byteLength}\n`, { status: 201 })
      },
    }
    const server = await listen({ timeouts: { bodyIdleMs: 300 }, mounts: () => [slow] })
    try {
      const s = await connect(server.port)
      const seen = collect(s)
      s.write('PUT /slow/f HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\n\r\ndata')
      await waitFor(() => /read 4/.test(seen.out), 'the answer', { timeoutMs: 3000 })
      s.destroy()
    } finally {
      await server.close()
    }
  })

  it('drops a connection that never finishes its headers', async () => {
    const server = await listen({ timeouts: { headersMs: 400 } })
    try {
      const s = await connect(server.port)
      const seen = collect(s)
      s.write('GET /up/f HTTP/1.1\r\nHost: x\r\nX-Slow: ')
      await waitFor(() => seen.closed, 'the header stall to be dropped', { timeoutMs: 4000 })
    } finally {
      await server.close()
    }
  })

  it('applies a configured request timeout to the whole request, for a mount that must be bounded', async () => {
    const server = await listen({ timeouts: { requestMs: 600, headersMs: 600, bodyIdleMs: 600 } })
    try {
      const s = await connect(server.port)
      const seen = collect(s)
      s.write('PUT /up/f HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\n')
      const feed = setInterval(() => s.write('x'), 100)
      await waitFor(() => seen.closed || /^HTTP/.test(seen.out), 'the request to be cut', { timeoutMs: 6000 })
      clearInterval(feed)
      assert.doesNotMatch(seen.out, /^HTTP\/1\.1 201/)
      s.destroy()
    } finally {
      await server.close()
    }
  })
})

describe('HTTP request body', () => {
  it('closes the connection when a mount cancels the body it stopped reading', async () => {
    const quitter: HttpMount = {
      prefix: '/quit',
      auth: 'none',
      async handle(request) {
        await request.body?.cancel()
        return new Response('done\n')
      },
    }
    const server = await listen({ mounts: () => [quitter] })
    try {
      const s = await connect(server.port)
      const seen = collect(s)
      s.write('PUT /quit/f HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nhalf')
      await waitFor(() => seen.closed, 'the connection to close', { timeoutMs: 3000 })
    } finally {
      await server.close()
    }
  })
})

describe('HTTP Expect: 100-continue', () => {
  const put = (path: string, headers = '') =>
    `PUT ${path} HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 1000000\r\n${headers}\r\n`

  it('answers 100 Continue once the mount reads the body, then the final status', async () => {
    const server = await listen()
    try {
      const s = await connect(server.port)
      const seen = collect(s)
      s.write(put('/dav/f', 'Authorization: Basic eDp5\r\n'))
      await waitFor(() => seen.out.startsWith('HTTP/1.1 100 Continue\r\n\r\n'), 'the interim response')
      s.write(Buffer.alloc(1_000_000))
      await waitFor(() => /read 1000000\n/.test(seen.out), 'the final response')
      assert.match(seen.out, /HTTP\/1\.1 201 /)
      s.destroy()
    } finally {
      await server.close()
    }
  })

  it('sends no 100 to an unauthenticated mount request, answers 401 and closes', async () => {
    const server = await listen()
    try {
      const s = await connect(server.port)
      const seen = collect(s)
      s.write(put('/dav/f'))
      await waitFor(() => seen.closed, 'the connection to close')
      assert.match(seen.out, /^HTTP\/1\.1 401 /)
      assert.doesNotMatch(seen.out, /100 Continue/)
      assert.match(seen.out, /connection: close/i)
    } finally {
      await server.close()
    }
  })

  it('sends no 100 when the listener refuses the operator mount', async () => {
    const server = await listen({
      mounts: () => [sink('/api', 'operator')],
      authorize: async () => new Response('denied\n', { status: 401 }),
    })
    try {
      const s = await connect(server.port)
      const seen = collect(s)
      s.write(put('/api/f'))
      await waitFor(() => seen.closed, 'the connection to close')
      assert.match(seen.out, /^HTTP\/1\.1 401 /)
      assert.doesNotMatch(seen.out, /100 Continue/)
    } finally {
      await server.close()
    }
  })

  it('sends no 100 for a Content-Length over the mount limit', async () => {
    const server = await listen({ mounts: () => [{ ...sink('/small'), maxBodyBytes: 10 }] })
    try {
      const s = await connect(server.port)
      const seen = collect(s)
      s.write(put('/small/f'))
      await waitFor(() => seen.closed, 'the connection to close')
      assert.match(seen.out, /^HTTP\/1\.1 413 /)
      assert.doesNotMatch(seen.out, /100 Continue/)
    } finally {
      await server.close()
    }
  })

  it('answers a body-less request that sent Expect', async () => {
    const server = await listen({
      mounts: () => [{ prefix: '/g', auth: 'none', handle: async () => new Response('ok\n') }],
    })
    try {
      const s = await connect(server.port)
      const seen = collect(s)
      s.write('GET /g HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\n\r\n')
      await waitFor(() => /ok\n/.test(seen.out), 'the answer')
      s.destroy()
    } finally {
      await server.close()
    }
  })
})

describe('http.ini timeouts', () => {
  it('drops a stalled header and a stalled body at headers_timeout and body_idle_timeout', async () => {
    const root = tmpDir('http-timeouts')
    writeTree(root, {
      'package.json': '{"name":"http-timeouts-test","type":"module"}',
      'up.ts':
        "export const service = () => ({ name: 'up', http: [{ prefix: '/up', auth: 'none', maxBodyBytes: 1000, handle: async (r) => new Response(String((await r.arrayBuffer()).byteLength)) }] })\n",
      'config/services': `${root}/up.ts\n`,
      'config/me': 'mail.test\n',
      'config/smtp.ini': '[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
      'config/http.ini': '[main]\nhost=127.0.0.1\nport=0\nheaders_timeout=300ms\nbody_idle_timeout=300ms\n',
    })
    const server = await createServer({
      config: { dir: `${root}/config`, watch: false },
      log: { sinks: [recordSink()] },
    })
    try {
      await server.listen()
      const port = server.http?.port as number
      const header = collect(await connect(port))
      const body = collect(await connect(port))
      header.socket.write('GET /up HTTP/1.1\r\nX-Slow: ')
      body.socket.write('PUT /up/f HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nhalf')
      await waitFor(() => header.closed && body.closed, 'both stalls to be dropped', { timeoutMs: 4000 })
      assert.equal(body.out, '')
    } finally {
      await server.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
