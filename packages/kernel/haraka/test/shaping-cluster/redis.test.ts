import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import net from 'node:net'
import { after, test } from 'node:test'
import { createLogger } from '#core'
import { createRedisClient, createRespParser, type RawRedisClient } from '#redis'
import { waitFor } from '@haraka/testing'
import { shapingEvent, shapingStoreConformance } from '../../../../../conformance/outbound/shaping-kit.ts'
import { lazyValkey } from '../../../../../conformance/lib/valkey.ts'
import { createRedisShapingBackend } from '../../src/shaping-cluster/index.ts'
import { reportFromChild } from '../../../../../conformance/outbound/shaping-report.ts'

const valkey = lazyValkey('haraka-v4-t2s-valkey-shaping')
after(() => valkey.stop())

async function withClient<T>(fn: (c: RawRedisClient) => Promise<T>): Promise<T> {
  const { port, password } = await valkey.get()
  const c = createRedisClient({ port, password })
  try {
    return await fn(c)
  } finally {
    await c.close()
  }
}

const freshPrefix = () => `t:${randomBytes(6).toString('hex')}:`

shapingStoreConformance('redis (valkey)', {
  async cluster() {
    const { port, password } = await valkey.get()
    const options = { url: `redis://default:${password}@127.0.0.1:${port}`, prefix: freshPrefix() }
    return {
      backend: (o) => createRedisShapingBackend({ ...options, ...o }),
      stored: () => withClient(async (c) => (await c.command(['HLEN', `${options.prefix}overrides`])) as number),
      fromAnotherProcess: (e) =>
        reportFromChild(
          import.meta.resolve('../../src/shaping-cluster/index.ts'),
          'createRedisShapingBackend',
          options,
          e,
        ),
      dropConnections: () => withClient(async (c) => void (await c.command(['CLIENT', 'KILL', 'TYPE', 'normal']))),
      destroy: () =>
        withClient(async (c) => {
          const keys = (await c.command(['KEYS', `${options.prefix}*`])) as string[]
          if (keys.length) await c.command(['DEL', ...keys])
        }),
    }
  },
  unreachable: (o) => createRedisShapingBackend({ host: '127.0.0.1', port: 1, ...o }),
})

test('keys live under the prefix; a match set expires one window after its last match', async () => {
  const { port, password } = await valkey.get()
  const prefix = freshPrefix()
  const b = createRedisShapingBackend({ port, password, prefix, pollMs: 30 })
  try {
    await b.ready
    b.report(shapingEvent({ threshold: 2, windowMs: 5000 }))
    const hits = `${prefix}hits:site:google/0|ip1|google`
    const ttl = await withClient((c) =>
      waitFor(async () => {
        const ms = (await c.command(['PTTL', hits])) as number
        return ms > 0 ? ms : undefined
      }, 'the match set'),
    )
    assert.ok(ttl > 0 && ttl <= 5000, `pttl ${ttl}`)
    b.report(shapingEvent({ threshold: 2, windowMs: 5000 }))
    await waitFor(() => (b.overrides().length ? true : undefined), 'the override')
    const keys = await withClient(async (c) => (await c.command(['KEYS', `${prefix}*`])) as string[])
    assert.deepEqual(keys, [`${prefix}overrides`])
  } finally {
    b.close()
    await b.ended
    await withClient((c) => c.command(['DEL', `${prefix}overrides`]))
  }
})

test('a URL other than redis:// is refused', () => {
  assert.throws(() => createRedisShapingBackend({ url: 'rediss://redis.example' }), /only redis:\/\//)
})

/**
 * A server whose override changed since it was read, `conflicts` times in a row: each swap answers with new data, an
 * ended override unless `live`. `swaps` counts the swaps it was asked for.
 */
async function racingServer(conflicts: number, live = false) {
  const state = { swaps: 0 }
  const sockets: net.Socket[] = []
  const server = net.createServer((socket) => {
    sockets.push(socket)
    const parse = createRespParser()
    socket.on('data', (chunk) => {
      for (const cmd of parse(chunk) as string[][]) {
        if (cmd[0] === 'HGETALL') socket.write('*0\r\n')
        else if (cmd[0] === 'HGET') socket.write('$-1\r\n')
        else if (cmd[1]?.includes('INCRBY')) socket.write(`*2\r\n:${++state.swaps}\r\n:${state.swaps}\r\n`)
        else if (cmd[2] === '2') socket.write('$0\r\n\r\n')
        else if (++state.swaps > conflicts) socket.write(':1\r\n')
        else {
          const expiresAt = live ? Date.now() + 60_000 : 1
          const o = JSON.stringify({ id: cmd[4], createdAt: 0, expiresAt, triggers: state.swaps })
          socket.write(`$${Buffer.byteLength(o)}\r\n${o}\r\n`)
        }
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const lines: string[] = []
  const log = createLogger(
    { sinks: [{ format: 'json', write: (r) => void lines.push(`${r.level} ${r.msg}`) }], level: 'debug' },
    { scope: 'boot' },
  )
  const b = createRedisShapingBackend({ port: (server.address() as net.AddressInfo).port, log })
  return {
    state,
    lines,
    b,
    async stop() {
      b.close()
      await b.ended
      for (const s of sockets) s.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

test('an override that changed under a firing host is read again and swapped', async () => {
  const s = await racingServer(1)
  try {
    await s.b.ready
    s.b.report(shapingEvent({ threshold: 1 }))
    await waitFor(() => s.state.swaps === 2, 'the second swap')
    await new Promise((r) => setTimeout(r, 50))
    assert.deepEqual(s.lines, [])
  } finally {
    await s.stop()
  }
})

test('a host that finds the rule fired by another while it writes leaves that override', async () => {
  const s = await racingServer(1, true)
  try {
    await s.b.ready
    s.b.report(shapingEvent({ threshold: 1 }))
    await waitFor(() => s.state.swaps === 1, 'the first swap')
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(s.state.swaps, 1)
    assert.deepEqual(s.lines, [])
  } finally {
    await s.stop()
  }
})

test('an override that keeps changing under a firing host is given up and logged', async () => {
  const s = await racingServer(Number.POSITIVE_INFINITY)
  try {
    await s.b.ready
    s.b.report(shapingEvent({ threshold: 1 }))
    await waitFor(
      () => (s.lines.some((l) => /changed 8 times while being written/.test(l)) ? true : undefined),
      'the warning',
    )
    assert.equal(s.state.swaps, 8)
  } finally {
    await s.stop()
  }
})

test('a warm-up count that keeps changing under a host is given up: nothing granted, logged', async () => {
  const s = await racingServer(Number.POSITIVE_INFINITY)
  try {
    await s.b.ready
    const grant = await s.b.warmup({ source: 'ip1', n: 1, perHour: 1000, perDay: null })
    assert.equal(grant.granted, 0)
    assert.equal(s.state.swaps, 8)
    assert.match(s.lines.join('\n'), /warm-up count of ip1 changed 8 times/)
  } finally {
    await s.stop()
  }
})
