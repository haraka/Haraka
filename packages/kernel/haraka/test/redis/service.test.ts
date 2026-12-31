import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { closedPort, waitFor } from '@haraka/testing'
import { createConfigLoader } from '@haraka/config/schema'
import { createLogger, type HarakaError } from '#core'
import { redisConfigSchema, redisEndpointOf } from '#redis'
import { lazyValkey } from '../../../../../conformance/lib/valkey.ts'
import { createRedisService, type RedisMulti, type RedisService } from '../../src/redis/service.ts'

const container = lazyValkey('haraka-v4-rd1-valkey-service')
after(() => container.stop())

const log = createLogger({ sinks: [], level: 'emerg' }, { scope: 'worker:0' })
const noLogLoader = { child: () => noLogLoader, info() {}, warn() {}, error() {} }

const services: RedisService[] = []
after(() => Promise.all(services.map((s) => s.close())))

async function serviceFor(redis: Record<string, Record<string, unknown>>) {
  const loader = createConfigLoader({ kind: 'objects', objects: { redis }, env: false }, noLogLoader)
  const service = createRedisService(await loader.load('redis.ini', redisConfigSchema), log)
  services.push(service)
  return service
}

async function live(extra: Record<string, unknown> = {}) {
  const valkey = await container.get()
  return {
    valkey,
    service: await serviceFor({ server: { port: valkey.port, ...extra }, opts: { password: valkey.password } }),
  }
}

const unique = (name: string) => `t:${process.pid}:${name}`

describe('redis service against valkey', () => {
  it('runs each typed command', async () => {
    const { service } = await live()
    const r = service.client
    const k = unique('cmds')
    assert.equal(await r.get(`${k}:a`), null)
    assert.equal(await r.set(`${k}:a`, 'x'), undefined)
    assert.equal(await r.get(`${k}:a`), 'x')
    await r.set(`${k}:n`, 7)
    assert.equal(await r.incr(`${k}:n`), 8)
    assert.equal(await r.incr(`${k}:n`, 5), 13)
    assert.equal(await r.incr(`${k}:n`, -3), 10)
    assert.equal(await r.incr(`${k}:fresh`), 1)
    assert.deepEqual(await r.mget(`${k}:a`, `${k}:missing`, `${k}:n`), ['x', null, '10'])
    assert.equal(await r.ttl(`${k}:a`), -1)
    assert.equal(await r.ttl(`${k}:missing`), -2)
    assert.equal(await r.expire(`${k}:a`, 100), true)
    assert.equal(await r.expire(`${k}:missing`, 100), false)
    assert.ok((await r.ttl(`${k}:a`)) > 90)
    await r.set(`${k}:ttl`, 'v', 50)
    assert.ok((await r.ttl(`${k}:ttl`)) > 40)
    assert.equal(await r.del(`${k}:a`, `${k}:n`, `${k}:missing`), 2)
  })

  it('runs the hash commands', async () => {
    const { service } = await live()
    const r = service.client
    const k = unique('hash')
    assert.deepEqual(await r.hgetall(k), {})
    assert.equal(await r.hset(k, { good: 1, bad: 'two' }), 2)
    assert.equal(await r.hset(k, { good: 3, extra: 'e' }), 1)
    assert.equal(await r.hget(k, 'good'), '3')
    assert.equal(await r.hget(k, 'nope'), null)
    assert.equal(await r.hincrby(k, 'good'), 4)
    assert.equal(await r.hincrby(k, 'fresh', -2), -2)
    assert.deepEqual(await r.hgetall(k), { good: '4', bad: 'two', extra: 'e', fresh: '-2' })
    assert.equal(await r.hdel(k, 'bad', 'extra', 'nope'), 2)
    assert.deepEqual(await r.hgetall(k), { good: '4', fresh: '-2' })
  })

  it('stores a value as the text it is given: no JSON', async () => {
    const { service } = await live()
    const k = unique('text')
    await service.client.set(k, '{"a":1}')
    assert.equal(await service.client.get(k), '{"a":1}')
    await service.client.set(k, 'héllo')
    assert.equal(await service.client.get(k), 'héllo')
  })

  it('command() runs any command and returns the raw reply', async () => {
    const { service } = await live()
    const k = unique('zset')
    assert.equal(await service.client.command(['ZADD', k, 2, 'b', 1, 'a']), 2)
    assert.deepEqual(await service.client.command(['ZRANGE', k, 0, -1]), ['a', 'b'])
    assert.equal(await service.client.command(['PING']), 'PONG')
  })

  it('rejects with REDIS_COMMAND, not temporary, for an error reply', async () => {
    const { service } = await live()
    const k = unique('wrongtype')
    await service.client.set(k, 'text')
    await assert.rejects(service.client.hget(k, 'f'), (err: HarakaError) => {
      assert.equal(err.code, 'REDIS_COMMAND')
      assert.equal(err.temporary, false)
      assert.match(err.message, /WRONGTYPE/)
      return true
    })
    await assert.rejects(service.client.command(['NOSUCH']), { code: 'REDIS_COMMAND' })
    assert.equal(await service.client.get(k), 'text', 'the connection survives an error reply')
  })

  it('multi() sends one transaction and types each reply', async () => {
    const { service } = await live()
    const k = unique('multi')
    const [first, second, third, hash, all] = await service.client
      .multi()
      .set(`${k}:a`, 'one')
      .incr(`${k}:n`, 2)
      .get(`${k}:a`)
      .hincrby(`${k}:h`, 'f')
      .hgetall(`${k}:h`)
      .exec()
    assert.deepEqual([first, second, third, hash, all], [undefined, 2, 'one', 1, { f: '1' }])
    assert.deepEqual(await service.client.multi().exec(), [])
  })

  it('multi() takes a list of commands of a length known at run time', async () => {
    const { service } = await live()
    const k = unique('dynamic')
    const transaction: RedisMulti<unknown[]> = service.client.multi()
    for (const field of ['a', 'b', 'a']) transaction.hincrby(k, field)
    assert.deepEqual(await transaction.exec(), [1, 1, 2])
  })

  it('multi() runs its commands with no other command between them', async () => {
    const { service } = await live()
    const k = unique('atomic')
    const run = () => service.client.multi().incr(k).incr(k).exec()
    const results = await Promise.all(Array.from({ length: 20 }, run))
    for (const [a, b] of results) assert.equal((b as number) - (a as number), 1)
    assert.equal(await service.client.get(k), '40')
  })

  it('multi() rejects when a command errors, and the others have run', async () => {
    const { service } = await live()
    const k = unique('multierr')
    await service.client.set(`${k}:s`, 'text')
    await assert.rejects(service.client.multi().incr(`${k}:ok`).hget(`${k}:s`, 'f').exec(), { code: 'REDIS_COMMAND' })
    assert.equal(await service.client.get(`${k}:ok`), '1')
    await assert.rejects(service.client.multi().command(['INCR']).exec(), { code: 'REDIS_COMMAND' })
    const sent = service.client.multi().incr(k)
    await sent.exec()
    await assert.rejects(sent.exec(), /once/)
  })

  it('multi() hands back the raw reply of a command without a typed method', async () => {
    const { service } = await live()
    const k = unique('rawmulti')
    assert.deepEqual(await service.client.multi().command(['ZADD', k, 1, 'a']).command(['ZRANGE', k, 0, -1]).exec(), [
      1,
      ['a'],
    ])
  })

  it('multi() rejects when a watched key changed before it ran', async () => {
    const { valkey, service } = await live()
    const other = await serviceFor({ server: { port: valkey.port }, opts: { password: valkey.password } })
    const k = unique('watched')
    await service.client.command(['WATCH', k])
    await other.client.set(k, 'changed')
    await assert.rejects(service.client.multi().incr(`${k}:n`).exec(), { code: 'REDIS_COMMAND', message: /aborted/ })
    assert.equal(await service.client.get(`${k}:n`), null, 'nothing ran')
  })

  it('reconnects after the server restarts', async () => {
    const { valkey, service } = await live()
    const k = unique('restart')
    await service.client.set(k, 'before')
    await valkey.restart()
    await waitFor(
      () =>
        service.client.set(k, 'after').then(
          () => true,
          (err: HarakaError) => {
            assert.equal(err.code, 'REDIS_UNAVAILABLE')
            assert.equal(err.temporary, true)
            return false
          },
        ),
      'the service to reconnect',
      { timeoutMs: 30_000, intervalMs: 50 },
    )
    assert.equal(await service.client.get(k), 'after')
  })

  it('selects the database of [opts] database, and [server] db wins', async () => {
    const valkey = await container.get()
    const k = unique('db')
    const one = await serviceFor({ server: { port: valkey.port }, opts: { password: valkey.password, database: 1 } })
    const other = await serviceFor({
      server: { port: valkey.port, db: 2 },
      opts: { password: valkey.password, database: 1 },
    })
    const zero = await serviceFor({ server: { port: valkey.port, password: valkey.password } })
    await one.client.set(k, 'in one')
    assert.equal(await other.client.get(k), null)
    assert.equal(await zero.client.get(k), null)
    assert.equal(
      await (
        await serviceFor({ server: { port: valkey.port, db: 1 }, opts: { password: valkey.password } })
      ).client.get(k),
      'in one',
    )
  })

  it('a wrong password rejects with REDIS_UNAVAILABLE naming the server', async () => {
    const valkey = await container.get()
    const service = await serviceFor({ server: { port: valkey.port, password: 'wrong' } })
    await assert.rejects(service.client.get('x'), {
      code: 'REDIS_UNAVAILABLE',
      message: new RegExp(`127.0.0.1:${valkey.port}`),
    })
  })

  it('close() lets the commands in flight finish; later commands reject', async () => {
    const { service } = await live()
    const k = unique('close')
    assert.equal(await service.client.get(k), null)
    const pending = service.client.set(k, 'last')
    await service.close()
    await pending
    await assert.rejects(service.client.get(k), { code: 'REDIS_UNAVAILABLE', message: /shut down/ })
    await service.close()
    const again = await live()
    assert.equal(await again.service.client.get(k), 'last')
  })
})

describe('redis service without a server', () => {
  it('names host:port in the error when nothing listens', async () => {
    const port = await closedPort()
    const service = await serviceFor({ server: { port } })
    await assert.rejects(service.client.get('a'), (err: HarakaError) => {
      assert.equal(err.code, 'REDIS_UNAVAILABLE')
      assert.equal(err.temporary, true)
      assert.match(err.message, new RegExp(`127\\.0\\.0\\.1:${port}`))
      return true
    })
    await assert.rejects(service.client.multi().incr('a').exec(), { code: 'REDIS_UNAVAILABLE' })
  })

  it('opens no connection until the first command, and one for all of them', async () => {
    const sockets: net.Socket[] = []
    const server = net.createServer((s) => {
      sockets.push(s)
      s.on('data', (d) => {
        for (const _ of d.toString().matchAll(/GET/g)) s.write('$-1\r\n')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as net.AddressInfo).port
    try {
      const service = await serviceFor({ server: { port } })
      assert.equal(sockets.length, 0, 'created')
      assert.equal(await service.client.get('a'), null)
      assert.equal(await service.client.get('b'), null)
      assert.equal(sockets.length, 1)
    } finally {
      for (const s of sockets) s.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('a service that never ran a command closes at once', async () => {
    const port = await closedPort()
    const service = await serviceFor({ server: { port } })
    await service.close()
  })
})

describe('redis.ini', () => {
  const reading = (text: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redis-ini-'))
    fs.writeFileSync(path.join(dir, 'redis.ini'), text)
    return { dir, loader: createConfigLoader({ kind: 'directory', dir, watch: false }, noLogLoader) }
  }

  it('has the v3 defaults and reads [server] over [opts]', async () => {
    const empty = reading('')
    const defaults = (await empty.loader.load('redis.ini', redisConfigSchema)).current().value
    assert.deepEqual(redisEndpointOf(defaults), {
      host: '127.0.0.1',
      port: 6379,
      db: undefined,
      username: undefined,
      password: undefined,
    })
    const blank = reading('[server]\npassword=\n[opts]\npassword=\n')
    const unset = (await blank.loader.load('redis.ini', redisConfigSchema)).current().value
    assert.equal(redisEndpointOf(unset).password, undefined)
    await blank.loader.close()
    fs.rmSync(blank.dir, { recursive: true })
    const v3 = reading(
      '[server]\nhost=redis.example\nport=6380\n[pubsub]\nhost=other\n[opts]\npassword=pw\ndatabase=3\n',
    )
    const read = (await v3.loader.load('redis.ini', redisConfigSchema)).current().value
    assert.deepEqual(redisEndpointOf(read), {
      host: 'redis.example',
      port: 6380,
      db: 3,
      username: undefined,
      password: 'pw',
    })
    for (const { dir, loader } of [empty, v3]) {
      await loader.close()
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('a reload before the first command only changes where the first command connects', async () => {
    const valkey = await container.get()
    const k = unique('reload-early')
    const { dir, loader } = reading(`[server]\nport=${valkey.port}\ndb=4\n[opts]\npassword=${valkey.password}\n`)
    const service = createRedisService(await loader.load('redis.ini', redisConfigSchema), log)
    services.push(service)
    fs.writeFileSync(
      path.join(dir, 'redis.ini'),
      `[server]\nport=${valkey.port}\ndb=5\n[opts]\npassword=${valkey.password}\n`,
    )
    await loader.reload('redis.ini')
    await service.client.set(k, 'five')
    fs.writeFileSync(
      path.join(dir, 'redis.ini'),
      `[server]\nport=${valkey.port}\ndb=4\n[opts]\npassword=${valkey.password}\n`,
    )
    await loader.reload('redis.ini')
    assert.equal(await service.client.get(k), null, 'database 4 does not have it')
    await loader.close()
    fs.rmSync(dir, { recursive: true })
  })

  it('a reload to another server drops the connection and the next command connects to the new one', async () => {
    const valkey = await container.get()
    const k = unique('reload')
    const { dir, loader } = reading(`[server]\nport=${valkey.port}\ndb=4\n[opts]\npassword=${valkey.password}\n`)
    const service = createRedisService(await loader.load('redis.ini', redisConfigSchema), log)
    services.push(service)
    await service.client.set(k, 'four')
    fs.writeFileSync(
      path.join(dir, 'redis.ini'),
      `[server]\nport=${valkey.port}\ndb=5\n[opts]\npassword=${valkey.password}\n`,
    )
    await loader.reload('redis.ini')
    assert.equal(await service.client.get(k), null, 'database 5')
    fs.writeFileSync(
      path.join(dir, 'redis.ini'),
      `[server]\nport=${valkey.port}\ndb=4\n[opts]\npassword=${valkey.password}\n`,
    )
    await loader.reload('redis.ini')
    assert.equal(await service.client.get(k), 'four')
    await loader.close()
    fs.rmSync(dir, { recursive: true })
  })
})
