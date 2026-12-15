import assert from 'node:assert/strict'
import net from 'node:net'
import { after, describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { bounded, closedPort, waitFor } from '@haraka/testing'
import { createRedisClient, type RedisLog, RespError } from '../../src/redis/index.ts'
import { lazyValkey } from '../../../../../conformance/lib/valkey.ts'

const container = lazyValkey('haraka-v4-t2s-valkey-client')
const valkey = () => container.get()
after(() => container.stop())

/** A server that answers each connection with `reply`; returns its port, the connections, and `stop`. */
async function fakeServer(reply: string) {
  const sockets: net.Socket[] = []
  const server = net.createServer((socket) => {
    sockets.push(socket)
    socket.on('data', () => socket.write(reply))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as net.AddressInfo).port,
    sockets,
    stop: async () => {
      for (const s of sockets) s.destroy()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

/** a RedisLog collecting `level message` lines */
function capturedLog() {
  const lines: string[] = []
  const log: RedisLog = {
    info: (message) => lines.push(`info ${message}`),
    warn: (message) => lines.push(`warn ${message}`),
    error: (message, err) => lines.push(`error ${message}${err ? ` ${err.message}` : ''}`),
  }
  return { log, lines }
}

const notRespError = (pattern: RegExp) => (err: Error) => !(err instanceof RespError) && pattern.test(err.message)

describe('redis client deadlines', () => {
  it('fails a command the server never answers after timeoutMs, and drops that connection', async () => {
    const silent = await fakeServer('')
    const c = createRedisClient({ port: silent.port, timeoutMs: 100 })
    try {
      const pending = assert.rejects(c.command(['PING']), notRespError(/timed out after 100 ms/))
      await bounded(pending, 'the unanswered command to fail', 2000)
      await waitFor(() => silent.sockets[0]?.destroyed, 'the connection to close')
      const unanswered = createRedisClient({ port: silent.port, password: 'pw', timeoutMs: 100 })
      await assert.rejects(unanswered.command(['PING']), notRespError(/timed out after 100 ms/))
      await unanswered.close()
    } finally {
      await c.close()
      await silent.stop()
    }
  })

  it('keeps an idle connection open past timeoutMs', async () => {
    const pong = await fakeServer('+PONG\r\n')
    const c = createRedisClient({ port: pong.port, timeoutMs: 50 })
    try {
      assert.equal(await c.command(['PING']), 'PONG')
      await sleep(150)
      assert.equal(await c.command(['PING']), 'PONG')
      assert.equal(pong.sockets.length, 1)
    } finally {
      await c.close()
      await pong.stop()
    }
  })
})

describe('redis client', () => {
  it('sends commands and matches their replies in order, pipelined', async () => {
    const { port, password } = await valkey()
    const c = createRedisClient({ url: `redis://default:${password}@127.0.0.1:${port}` })
    try {
      const replies = await Promise.all([
        c.command(['SET', 'client:a', 'é']),
        c.command(['GET', 'client:a']),
        c.command(['INCR', 'client:n']),
        c.command(['GET', 'client:missing']),
        c.command(['EVAL', "return {1, 'x'}", '0']),
      ])
      assert.deepEqual(replies, ['OK', 'é', 1, null, [1, 'x']])
      await assert.rejects(c.command(['NOSUCHCOMMAND']), (err: Error) => err instanceof RespError)
      assert.equal(await c.command(['GET', 'client:a']), 'é')
    } finally {
      await c.close()
    }
  })

  it('selects the database of the URL; a refused SELECT fails the commands behind it', async () => {
    const { port, password } = await valkey()
    const one = createRedisClient({ url: `redis://:${password}@127.0.0.1:${port}/1` })
    const zero = createRedisClient({ port, password })
    try {
      await one.command(['SET', 'client:db', 'one'])
      assert.equal(await zero.command(['GET', 'client:db']), null)
      assert.equal(await one.command(['GET', 'client:db']), 'one')
    } finally {
      await Promise.all([one.close(), zero.close()])
    }
    const bad = createRedisClient({ port, password, db: 99_999 })
    await assert.rejects(bad.command(['PING']), /DB index is out of range/)
    await bad.close()
  })

  it('runs no command behind a refused SELECT: it would land in database 0', async () => {
    const { port, password } = await valkey()
    const { log, lines } = capturedLog()
    const bad = createRedisClient({ port, password, db: 99_999, logger: log })
    const zero = createRedisClient({ port, password })
    try {
      await assert.rejects(bad.command(['SET', 'client:held', 'x']), notRespError(/DB index is out of range/))
      assert.equal(await zero.command(['GET', 'client:held']), null)
      assert.equal(lines.filter((l) => l.startsWith('error redis: handshake with')).length, 1)
    } finally {
      await Promise.all([bad.close(), zero.close()])
    }
  })

  it('fails every command on a wrong password with the AUTH error; without one, with NOAUTH', async () => {
    const { port } = await valkey()
    const { log, lines } = capturedLog()
    const wrong = createRedisClient({ port, password: 'wrong', db: 1, logger: log })
    await assert.rejects(wrong.command(['PING']), notRespError(/WRONGPASS|invalid username-password/))
    await wrong.close()
    assert.equal(lines.length, 1)
    assert.match(lines[0] as string, /^error redis: handshake with 127\.0\.0\.1:\d+ failed: WRONGPASS/)
    const none = createRedisClient({ port })
    await assert.rejects(none.command(['PING']), /NOAUTH/)
    await none.close()
  })

  it('stops at a refused AUTH when the accepted SELECT reply behind it comes in the same read', async () => {
    // Redis without a password refuses AUTH and accepts SELECT. A real server may send the two replies in separate
    // reads; this one writes both at once.
    const server = await fakeServer('-ERR AUTH <password> called without any password configured\r\n+OK\r\n')
    const { log, lines } = capturedLog()
    const c = createRedisClient({ port: server.port, password: 'p', db: 1, logger: log })
    try {
      await assert.rejects(c.command(['PING']), notRespError(/without any password configured/))
      assert.equal(lines.length, 1)
      assert.match(lines[0] as string, /^error redis: handshake with .* failed: ERR AUTH/)
    } finally {
      await c.close()
      await server.stop()
    }
  })

  it('reconnects on the next command after the server drops the connection', async () => {
    const { port, password } = await valkey()
    const c = createRedisClient({ port, password })
    const killer = createRedisClient({ port, password })
    try {
      const id = await c.command(['CLIENT', 'ID'])
      assert.equal(await killer.command(['CLIENT', 'KILL', 'ID', String(id)]), 1)
      // a command sent before the close arrives fails with the connection; the next one reconnects
      const next = await c.command(['CLIENT', 'ID']).catch(() => c.command(['CLIENT', 'ID']))
      assert.notEqual(next, id)
    } finally {
      await Promise.all([c.close(), killer.close()])
    }
  })

  it('rejects commands when the server is unreachable, or the client closed', async () => {
    const c = createRedisClient({ host: '127.0.0.1', port: 1 })
    await assert.rejects(c.command(['PING']), /ECONNREFUSED/)
    await assert.rejects(c.command(['PING']), /ECONNREFUSED/)
    await c.close()
    await c.close()
    await assert.rejects(c.command(['PING']), /redis client closed/)
  })

  it('drops the connection on a protocol violation, failing its commands', async () => {
    const server = await fakeServer('?garbage\r\n')
    const c = createRedisClient({ port: server.port })
    const { log, lines } = capturedLog()
    const logged = createRedisClient({ port: server.port, logger: log })
    try {
      await assert.rejects(c.command(['PING']), notRespError(/unexpected type byte/))
      await assert.rejects(c.command(['PING']), /unexpected type byte/)
      assert.equal(server.sockets.length, 2)
      await assert.rejects(logged.command(['PING']), /unexpected type byte/)
      assert.ok(lines.some((l) => /^error redis: protocol error from .*unexpected type byte/.test(l)))
    } finally {
      await Promise.all([c.close(), logged.close()])
      await server.stop()
    }
  })

  it('drops the connection on an unrequested reply', async () => {
    const server = await fakeServer('+OK\r\n+OK\r\n')
    const { log, lines } = capturedLog()
    const c = createRedisClient({ port: server.port, logger: log })
    try {
      assert.equal(await c.command(['PING']), 'OK')
      await waitFor(() => lines.some((l) => l.startsWith('error redis: unexpected reply from')), 'the drop')
      assert.equal(await c.command(['PING']), 'OK')
      assert.equal(server.sockets.length, 2)
    } finally {
      await c.close()
      await server.stop()
    }
  })
})

describe('redis client with reconnect', () => {
  it('reconnects with backoff; while down, commands fail at once; close stops the retries', async () => {
    const port = await closedPort()
    const { log, lines } = capturedLog()
    const c = createRedisClient({ port, logger: log, logPrefix: 'kv', reconnect: { minDelayMs: 20, maxDelayMs: 40 } })
    await assert.rejects(c.command(['PING']), /ECONNREFUSED/)
    await assert.rejects(c.command(['PING']), /unreachable/)
    await waitFor(() => lines.length >= 3, 'three retries')
    assert.match(
      lines[0] as string,
      /^warn kv: connection to 127\.0\.0\.1:\d+ lost \(.*ECONNREFUSED.*\); retrying in 20ms$/,
    )
    assert.match(lines[1] as string, /retrying in 40ms$/)
    assert.match(lines[2] as string, /retrying in 40ms$/)
    await c.close()
    const retries = lines.length
    await sleep(100)
    assert.equal(lines.length, retries)
    await assert.rejects(c.command(['PING']), /redis client closed/)
  })

  it('connects at once and again after the server drops the connection', async () => {
    const { port, password } = await valkey()
    const { log, lines } = capturedLog()
    const c = createRedisClient({ port, password, logger: log, reconnect: {} })
    const killer = createRedisClient({ port, password })
    try {
      await waitFor(() => lines.includes(`info redis: connected to 127.0.0.1:${port}`), 'the connection')
      const id = await c.command(['CLIENT', 'ID'])
      await killer.command(['CLIENT', 'KILL', 'ID', String(id)])
      await waitFor(() => lines.filter((l) => l.includes('connected to')).length === 2, 'the reconnect')
      assert.ok(lines.some((l) => l.startsWith('warn redis: connection to') && l.endsWith('retrying in 100ms')))
      assert.notEqual(await c.command(['CLIENT', 'ID']), id)
    } finally {
      await Promise.all([c.quit(), killer.close()])
    }
  })
})

describe('redis client quit', () => {
  it('sends QUIT after the commands in flight', async () => {
    const { port, password } = await valkey()
    const c = createRedisClient({ port, password })
    const other = createRedisClient({ port, password })
    try {
      await c.command(['DEL', 'client:quit'])
      const last = c.command(['SET', 'client:quit', 'last'])
      await c.quit()
      assert.equal(await last, 'OK')
      assert.equal(await other.command(['GET', 'client:quit']), 'last')
      await assert.rejects(c.command(['PING']), /redis client closed/)
      await c.quit()
    } finally {
      await other.close()
    }
  })

  it('closes at once while the handshake is pending', async () => {
    const server = await fakeServer('')
    const c = createRedisClient({ port: server.port, password: 'p' })
    try {
      const pending = c.command(['PING'])
      await waitFor(() => server.sockets.length === 1, 'the connection')
      await c.quit()
      await assert.rejects(pending, /redis connection closed/)
    } finally {
      await server.stop()
    }
  })
})
