import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { redisEndpoint } from '../../src/redis/index.ts'

describe('redisEndpoint', () => {
  it('reads the endpoint from a URL or from host/port, with defaults', () => {
    assert.deepEqual(redisEndpoint({ url: 'redis://us%40r:p%3Ass@redis.example:6380/2' }), {
      host: 'redis.example',
      port: 6380,
      username: 'us@r',
      password: 'p:ss',
      db: 2,
    })
    assert.deepEqual(redisEndpoint({ url: 'redis://redis.example', password: 'x', username: 'u' }), {
      host: 'redis.example',
      port: 6379,
      username: 'u',
      password: 'x',
      db: undefined,
    })
    assert.deepEqual(redisEndpoint({ db: 3 }), {
      host: '127.0.0.1',
      port: 6379,
      username: undefined,
      password: undefined,
      db: 3,
    })
    assert.throws(() => redisEndpoint({ url: 'rediss://redis.example' }), /rediss:\/\/ is not supported/)
  })
})
