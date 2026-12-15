import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import http from 'node:http'
import net from 'node:net'
import { after, describe, it } from 'node:test'
import { createLogger, textSink } from '#core'
import { type RunningHttp, startHttp } from '../src/http.ts'
import type { HttpMount } from '../src/service.ts'

const log = createLogger({ sinks: [textSink(() => undefined)], level: 'info' }, { scope: 'boot' })
const get = (port: number, path: string, headers: Record<string, string> = {}) =>
  new Promise<{ status: number; body: string }>((resolve) => {
    http.get({ port, host: '127.0.0.1', path, headers, agent: false }, (res) => {
      let body = ''
      res.on('data', (d: Buffer) => {
        body += d.toString()
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    })
  })

describe('HTTP diagnostics', () => {
  let server: RunningHttp
  const requests: Record<string, unknown>[] = []
  const refused: Record<string, unknown>[] = []
  const onRequest = (m: unknown) => void requests.push(m as Record<string, unknown>)
  const onRefused = (m: unknown) => void refused.push(m as Record<string, unknown>)
  after(() => server?.close())

  it('publishes each request with its mount, method and status, and a connection the per-IP cap refused', async () => {
    const mounts: HttpMount[] = [
      {
        prefix: '/api',
        auth: 'none',
        async handle(request) {
          if (new URL(request.url).pathname === '/api/boom') throw new Error('boom')
          return new Response(request.method)
        },
      },
      { prefix: '/operator', auth: 'operator', handle: async () => new Response('secret') },
    ]
    diagnostics_channel.subscribe('haraka:http:request', onRequest)
    diagnostics_channel.subscribe('haraka:listener:refused', onRefused)
    server = await startHttp({
      host: '127.0.0.1',
      port: 0,
      mounts: () => mounts,
      authorize: async (mount) =>
        mount.auth === 'operator' ? new Response('operator credentials required\n', { status: 401 }) : null,
      log,
      maxConnectionsPerIp: 3,
    })
    try {
      assert.deepEqual(await get(server.port, '/api/x'), { status: 200, body: 'GET' })
      assert.equal((await get(server.port, '/api/boom')).status, 500)
      assert.equal((await get(server.port, '/operator/x')).status, 401)
      assert.equal((await get(server.port, '/nowhere')).status, 404)
      const open = () =>
        new Promise<net.Socket>((resolve) => {
          const s = net.connect(server.port, '127.0.0.1', () => resolve(s))
        })
      const held = [await open(), await open(), await open()]
      const extra = await open()
      await new Promise((r) => extra.once('close', r))
      for (const s of held) s.destroy()
    } finally {
      diagnostics_channel.unsubscribe('haraka:http:request', onRequest)
      diagnostics_channel.unsubscribe('haraka:listener:refused', onRefused)
      await server.close()
    }
    assert.deepEqual(
      requests.map((r) => [r.mount, r.method, r.status, (r.durationMs as number) >= 0]),
      [
        ['/api', 'GET', '200', true],
        ['/api', 'GET', '500', true],
        ['/operator', 'GET', '401', true],
        ['', 'GET', '404', true],
      ],
    )
    assert.deepEqual(refused, [{ protocol: 'http', reason: 'max_connections_per_ip' }])
  })

  it('logs a failed request by its path, never its query string', async () => {
    const lines: string[] = []
    const failing = await startHttp({
      host: '127.0.0.1',
      port: 0,
      mounts: () => [
        {
          prefix: '/api',
          auth: 'none',
          handle: async () => {
            throw new Error('boom')
          },
        },
      ],
      authorize: async () => null,
      log: createLogger({ sinks: [textSink((l) => void lines.push(l))], level: 'info' }, { scope: 'boot' }),
    })
    try {
      assert.equal((await get(failing.port, '/api/unsubscribe?token=s3cret')).status, 500)
    } finally {
      await failing.close()
    }
    const failed = lines.filter((l) => l.includes('failed: boom'))
    assert.equal(failed.length, 1)
    assert.match(failed[0] as string, /GET \/api\/unsubscribe failed: boom/)
    assert.doesNotMatch(lines.join('\n'), /s3cret/)
  })
})
