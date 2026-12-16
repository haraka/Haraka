import assert from 'node:assert/strict'
import net from 'node:net'
import { after, before, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { closedPort, waitFor } from '@haraka/testing'
import { unusedPort } from '../../../../../conformance/auth/ports.ts'
import { docker, runDetached } from '../../../../../conformance/lib/docker.ts'
import { redisEndpoint } from '#redis'
import { createRedisKv, type RedisKv, type RedisKvOptions } from '../../src/ban/redis-kv.ts'
import { createBanService } from '../../src/ban/service.ts'
import { capturedLog } from './support.ts'
import { testImage } from '../../../../../conformance/lib/test-images.ts'

const PASSWORD = 'haraka-ban-test'
let name = ''
let port = 0
let stop: (() => Promise<void>) | undefined

async function valkeyCli(...args: string[]): Promise<string> {
  return (await docker(['exec', name, 'valkey-cli', '-a', PASSWORD, '--no-auth-warning', ...args])).trim()
}

async function ready(): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if ((await valkeyCli('ping').catch(() => '')) === 'PONG') return
    await sleep(100)
  }
  throw new Error('valkey did not start')
}

before(async () => {
  for (let attempt = 0; stop === undefined; attempt++) {
    // An OS-chosen port, published explicitly so it survives the restart test's `docker stop`/`start`.
    port = await unusedPort()
    const args = [
      '-p',
      `127.0.0.1:${port}:6379`,
      testImage('valkey/valkey:latest'),
      'valkey-server',
      '--requirepass',
      PASSWORD,
    ]
    try {
      const container = await runDetached('haraka-v4-s-auth-valkey', [...args, '--save', '', '--appendonly', 'no'])
      name = container.name
      stop = container.stop
    } catch (err) {
      if (attempt === 5) throw err
    }
  }
  await ready()
})

after(async () => stop?.())

const open: RedisKv[] = []
function connect(extra: Partial<RedisKvOptions> = {}) {
  const { log, capture } = capturedLog()
  const kv = createRedisKv({ port, password: PASSWORD, log, retryMs: 20, maxRetryMs: 200, ...extra })
  open.push(kv)
  return { kv, capture }
}
after(async () => {
  for (const kv of open) await kv.close()
})

/**
 * `key` was set to expire `seconds` after `since` (`performance.now()` before the command). TTL rounds the remaining
 * time to the nearest second, and `docker exec` takes seconds on a loaded host: the lower bound allows for that.
 */
async function assertTtl(key: string, seconds: number, since: number): Promise<void> {
  const ttl = Number(await valkeyCli('TTL', key))
  const passed = Math.ceil((performance.now() - since) / 1000)
  const ok = ttl === -2 ? passed >= seconds : ttl >= seconds - passed && ttl <= seconds
  assert.ok(ok, `TTL ${key} is ${ttl}: set to ${seconds} s, ${passed} s ago`)
}

/** `check` throws while the connection is down: that counts as not yet. */
const until = (check: () => Promise<boolean>, what: string) => waitFor(() => check().catch(() => false), what)

describe('redis kv against Valkey', () => {
  test('get, set with EX, delete', async () => {
    const { kv } = connect()
    assert.equal(await kv.get('t:missing'), null)
    await kv.set('t:a', 'é one')
    assert.equal(await kv.get('t:a'), 'é one')
    assert.equal(await valkeyCli('TTL', 't:a'), '-1')
    let since = performance.now()
    await kv.set('t:b', 'x', 100)
    await assertTtl('t:b', 100, since)
    since = performance.now()
    await kv.set('t:kept', 'x', { ttl: 100, keep: true })
    await assertTtl('t:kept', 100, since)
    since = performance.now()
    await kv.set('t:c', 'x', 0.2)
    // a fractional TTL rounds up to EX 1
    await assertTtl('t:c', 1, since)
    await until(async () => (await kv.get('t:c')) === null, 't:c to expire')
    assert.equal(await kv.delete('t:a'), true)
    assert.equal(await kv.delete('t:a'), false)
  })

  test('incr sets the TTL only on a new key', async () => {
    const { kv } = connect()
    assert.equal(await kv.incr('t:n'), 1)
    assert.equal(await kv.incr('t:n', 4), 5)
    assert.equal(await valkeyCli('TTL', 't:n'), '-1')
    let since = performance.now()
    assert.equal(await kv.incr('t:w', 1, 100), 1)
    await assertTtl('t:w', 100, since)
    since = performance.now()
    await valkeyCli('EXPIRE', 't:w', '500')
    assert.equal(await kv.incr('t:w', 1, 100), 2)
    await assertTtl('t:w', 500, since)
  })

  test('a command error is KV_COMMAND and the connection stays usable', async () => {
    const { kv } = connect()
    await kv.set('t:s', 'text')
    await assert.rejects(kv.incr('t:s', 1, undefined, new AbortController().signal), {
      code: 'KV_COMMAND',
      temporary: false,
    })
    assert.equal(await kv.get('t:s'), 'text')
  })

  test('a value larger than one socket read', async () => {
    const { kv } = connect()
    const big = 'x'.repeat(2 ** 20)
    await kv.set('t:big', big)
    assert.equal(await kv.get('t:big'), big)
  })

  test('pipelined commands keep their order', async () => {
    const { kv } = connect()
    const counts = await Promise.all(Array.from({ length: 1000 }, () => kv.incr('t:pipe', 1, 60)))
    assert.deepEqual(
      counts,
      Array.from({ length: 1000 }, (_, i) => i + 1),
    )
  })

  test('SELECT from the url path; AUTH from the url', async () => {
    const { log } = capturedLog()
    const kv = createRedisKv({ url: `redis://default:${PASSWORD}@127.0.0.1:${port}/3`, log })
    open.push(kv)
    await kv.set('t:db', 'three')
    assert.equal(await valkeyCli('-n', '3', 'GET', 't:db'), 'three')
    assert.equal(await valkeyCli('GET', 't:db'), '')
    const { kv: db2 } = connect({ db: 2 })
    assert.equal(await db2.get('t:db'), null)
  })

  test('a wrong password: commands fail KV_UNAVAILABLE and the handshake error is logged', async () => {
    const { kv, capture } = connect({ password: 'wrong' })
    await assert.rejects(kv.get('t:a'), { code: 'KV_UNAVAILABLE', temporary: true })
    assert.ok(capture.lines.some((l) => l.includes('redis kv: handshake with') && l.includes('WRONGPASS')))
  })

  test('an aborted signal rejects before and during a command', async () => {
    const { kv } = connect()
    await assert.rejects(kv.get('t:a', AbortSignal.abort(new Error('early'))), /early/)
    assert.equal(await kv.get('t:missing', new AbortController().signal), null)
    const ac = new AbortController()
    const pending = kv.get('t:a', ac.signal)
    ac.abort(new Error('late'))
    await assert.rejects(pending, /late/)
    assert.equal(await kv.get('t:missing'), null)
  })

  test('two services on one Valkey share bans and counts', async () => {
    const { log, capture } = capturedLog()
    const a = createBanService({ kv: connect().kv, log, config: { main: { key_prefix: `${name}:` } } })
    const b = createBanService({ kv: connect().kv, log, config: { main: { key_prefix: `${name}:` } } })
    const event = { ip: '2001:db8:7::1', username: 'dave', protocol: 'imap', reason: 'bad password', at: Date.now() }
    const since = performance.now()
    await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).record(event)))
    assert.equal((await b.isBanned('2001:db8:7::ffff')).banned, true)
    assert.deepEqual(
      (await a.list()).map((e) => e.target),
      ['2001:db8:7::/64'],
    )
    assert.equal(capture.lines.filter((l) => l.includes('ban: banned')).length, 1)
    // a first ban lasts 15 minutes
    await assertTtl(`${name}:ip:2001:db8:7::/64`, 900, since)
    assert.equal(await a.unban('2001:db8:7::/64'), true)
    assert.equal((await b.isBanned('2001:db8:7::1')).banned, false)
  })

  test('reconnects after a restart; commands while it is down fail at once', async () => {
    const { kv, capture } = connect()
    await kv.set('t:r', 'before')
    await docker(['stop', name])
    await assert.rejects(kv.get('t:r'), { code: 'KV_UNAVAILABLE' })
    await docker(['start', name])
    await ready()
    await until(async () => (await kv.get('t:r')) === null, 'reconnect')
    assert.ok(capture.lines.some((l) => /\[WARN\] \[worker:0\] \[ban\] redis kv: connection to .* lost/.test(l)))
    assert.ok(capture.lines.filter((l) => l.includes('redis kv: connected to')).length >= 2)
  })

  test('close sends QUIT after the commands in flight; later commands fail', async () => {
    const { kv } = connect()
    assert.equal(await kv.get('t:q'), null)
    const pending = kv.set('t:q', 'last')
    await kv.close()
    await pending
    assert.equal(await valkeyCli('GET', 't:q'), 'last')
    await assert.rejects(kv.get('t:q'), { code: 'KV_UNAVAILABLE' })
    await kv.close()
  })
})

describe('redis kv against other servers', () => {
  test('nothing listening: KV_UNAVAILABLE, retries back off, close stops them', async () => {
    const dead = await closedPort()
    const { kv, capture } = connect({ port: dead, password: undefined })
    await assert.rejects(kv.get('a'), { code: 'KV_UNAVAILABLE', temporary: true })
    await assert.rejects(kv.get('a'), { code: 'KV_UNAVAILABLE', message: /unreachable/ })
    await until(async () => capture.lines.filter((l) => l.includes('ECONNREFUSED')).length >= 3, 'retries')
    await kv.close()
    const retries = capture.lines.length
    await sleep(300)
    assert.equal(capture.lines.length, retries)
  })

  /** a TCP server that answers each chunk with `reply(chunk)` */
  async function fakeServer(reply: (chunk: string) => string | undefined) {
    const sockets = new Set<net.Socket>()
    const server = net.createServer((s) => {
      sockets.add(s)
      s.on('data', (chunk) => {
        const out = reply(chunk.toString())
        if (out !== undefined) s.write(out)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return {
      port: (server.address() as net.AddressInfo).port,
      close: () => {
        for (const s of sockets) s.destroy()
        return new Promise((resolve) => server.close(resolve))
      },
    }
  }

  test('a protocol violation drops the connection', async () => {
    const server = await fakeServer(() => '?garbage\r\n')
    const { kv, capture } = connect({ port: server.port, password: undefined })
    await assert.rejects(kv.get('a'), { code: 'KV_UNAVAILABLE' })
    assert.ok(capture.lines.some((l) => l.includes('redis kv: protocol error')))
    await kv.close()
    await server.close()
  })

  test('an unrequested reply drops the connection', async () => {
    const server = await fakeServer(() => '+OK\r\n+OK\r\n')
    const { kv, capture } = connect({ port: server.port, password: undefined })
    assert.equal(await kv.get('a').catch((err: Error) => err.message), 'OK')
    await until(async () => capture.lines.some((l) => l.includes('redis kv: unexpected reply')), 'drop')
    await kv.close()
    await server.close()
  })

  test('close while the handshake is pending', async () => {
    let handshake = false
    const server = await fakeServer(() => {
      handshake = true
      return undefined
    })
    const { kv } = connect({ port: server.port })
    const pending = kv.get('a')
    const ac = new AbortController()
    const abandoned = assert.rejects(kv.get('b', ac.signal), /gone/)
    await waitFor(() => handshake, 'the handshake to reach the server')
    ac.abort(new Error('gone'))
    await kv.close()
    await assert.rejects(pending, { code: 'KV_UNAVAILABLE' })
    await abandoned
    await server.close()
  })
})

test('redisEndpoint: url wins, defaults otherwise', () => {
  assert.deepEqual(redisEndpoint({}), {
    host: '127.0.0.1',
    port: 6379,
    username: undefined,
    password: undefined,
    db: undefined,
  })
  assert.deepEqual(redisEndpoint({ url: 'redis://us%40r:p%3Ass@kv.example:7000/5', host: 'x', db: 1 }), {
    host: 'kv.example',
    port: 7000,
    username: 'us@r',
    password: 'p:ss',
    db: 5,
  })
  assert.deepEqual(redisEndpoint({ host: 'h', port: 1, username: 'u', password: 'p', db: 2 }), {
    host: 'h',
    port: 1,
    username: 'u',
    password: 'p',
    db: 2,
  })
})

test('a rediss:// URL is refused: there is no TLS, and AUTH would cross the network in the clear', () => {
  const { log } = capturedLog()
  assert.throws(() => createRedisKv({ url: 'rediss://:secret@127.0.0.1:1', log }), /only redis:\/\//)
})
