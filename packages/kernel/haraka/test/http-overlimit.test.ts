import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { describe, it } from 'node:test'
import { createLogger, textSink } from '#core'
import { waitFor } from '@haraka/testing'
import { startHttp } from '../src/http.ts'
import type { HttpMount } from '../src/service.ts'

const log = createLogger({ sinks: [textSink(() => {})], level: 'info' }, { scope: 'boot' })

const CAP = 64 * 1024

/** Reads up to CAP bytes and cancels the body past that, as the Autodiscover mount does. */
const capped: HttpMount = {
  prefix: '/capped',
  auth: 'none',
  async handle(request) {
    const reader = (request.body as ReadableStream<Uint8Array>).getReader()
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return new Response('ok\n')
      size += value.byteLength
      if (size > CAP) {
        await reader.cancel()
        return new Response('request too large\n', { status: 413 })
      }
    }
  },
}

const small: HttpMount = {
  prefix: '/small',
  auth: 'none',
  maxBodyBytes: 1000,
  handle: async (request) => new Response(`read ${(await request.arrayBuffer()).byteLength}\n`),
}

async function listen() {
  return startHttp({ host: '127.0.0.1', port: 0, mounts: () => [capped, small], authorize: async () => null, log })
}

function post(port: number, path: string, body: Buffer, headers: http.OutgoingHttpHeaders = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers, agent: false })
    req.on('response', (res) => {
      let text = ''
      res.on('data', (d: Buffer) => {
        text += d.toString()
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

describe('an over-limit request body is answered, not reset', () => {
  for (const expect of [false, true]) {
    const headers = expect ? { expect: '100-continue' } : {}
    const label = expect ? 'with Expect: 100-continue' : 'without Expect'

    it(`a mount that cancels its body at its own cap still gets its 413 through ${label}`, async () => {
      const server = await listen()
      try {
        for (let i = 0; i < 25; i++) {
          const r = await post(server.port, '/capped', Buffer.alloc(70_000, 120), headers)
          assert.deepEqual(r, { status: 413, body: 'request too large\n' })
        }
      } finally {
        await server.close()
      }
    })

    it(`a Content-Length over the mount limit gets its 413 through ${label}`, async () => {
      const server = await listen()
      try {
        for (let i = 0; i < 25; i++) {
          const r = await post(server.port, '/small', Buffer.alloc(30_000, 120), headers)
          assert.equal(r.status, 413)
          assert.equal(r.body, 'request body too large\n')
        }
      } finally {
        await server.close()
      }
    })

    it(`a chunked body that passes the limit gets its 413 through ${label}`, async () => {
      const server = await listen()
      try {
        for (let i = 0; i < 25; i++) {
          const r = await post(server.port, '/small', Buffer.alloc(30_000, 120), {
            ...headers,
            'transfer-encoding': 'chunked',
          })
          assert.equal(r.status, 413)
        }
      } finally {
        await server.close()
      }
    })
  }

  it('stops reading a body that keeps coming after the answer: the connection closes within a bounded read', async () => {
    const server = await listen()
    try {
      const s = net.connect(server.port, '127.0.0.1')
      await new Promise((resolve) => s.once('connect', resolve))
      let out = ''
      let closed = false
      s.on('data', (c) => {
        out += c.toString('latin1')
      })
      s.on('close', () => {
        closed = true
      })
      s.on('error', () => {})
      s.write(`POST /small HTTP/1.1\r\nHost: x\r\nContent-Length: ${64 << 20}\r\n\r\n`)
      let written = 0
      const chunk = Buffer.alloc(64 * 1024)
      while (!closed && written < 64 << 20) {
        if (!s.write(chunk)) await new Promise((resolve) => s.once('drain', resolve).once('close', resolve))
        written += chunk.length
      }
      await waitFor(() => closed, 'the connection to close', { timeoutMs: 8000 })
      assert.ok(written < 16 << 20, `the server took ${written} bytes of a 64 MiB body`)
      assert.match(out, /^HTTP\/1\.1 413 /)
    } finally {
      await server.close()
    }
  })
})
