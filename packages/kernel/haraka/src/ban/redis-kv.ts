import { HarakaError, type Cancellable, type KeyValueStore, kvTtl, type Logger } from '#core'
import { createRedisClient, type RedisEndpointOptions, RespError, type RespValue } from '#redis'

export interface RedisKvOptions extends RedisEndpointOptions {
  readonly log: Logger
  /** The first reconnect delay; it doubles per failed attempt up to `maxRetryMs`. */
  readonly retryMs?: number
  readonly maxRetryMs?: number
}

export interface RedisKv extends KeyValueStore {
  /** Sends QUIT after the commands in flight and stops reconnecting. */
  close(): Promise<void>
}

/** INCRBY, and EXPIRE only when the key has no TTL, i.e. this INCRBY created it. One script, so one atomic step. */
const INCR_TTL = `local v = redis.call('INCRBY', KEYS[1], ARGV[1])
if redis.call('TTL', KEYS[1]) == -1 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
return v`

const seconds = (ttl: number) => String(Math.max(1, Math.ceil(ttl)))

const kvError = (err: Error) =>
  err instanceof RespError
    ? new HarakaError('KV_COMMAND', `redis kv: ${err.message}`)
    : new HarakaError('KV_UNAVAILABLE', `redis kv: ${err.message}`, { temporary: true, cause: err })

/**
 * A KeyValueStore over one kept Redis or Valkey connection. Redis must not evict security state (`keep`): with
 * `maxmemory` set, its `maxmemory-policy` must be `noeviction` (a `volatile-*` policy evicts bans and locks, which
 * have TTLs). Commands issued while connecting wait for the handshake (AUTH, SELECT); while the connection is down between retries they fail at once with `KV_UNAVAILABLE`, so a caller
 * at connect time never waits on an absent server. A command in flight when the connection drops also fails with
 * `KV_UNAVAILABLE`: whether Redis applied it is unknown.
 */
export function createRedisKv(opts: RedisKvOptions): RedisKv {
  const client = createRedisClient({
    ...opts,
    reconnect: { minDelayMs: opts.retryMs, maxDelayMs: opts.maxRetryMs },
    logger: opts.log,
    logPrefix: 'redis kv',
  })

  // an aborted command still runs; its reply is dropped
  const command = (args: string[], signal: Cancellable) =>
    new Promise<RespValue>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason)
      const onAbort = () => reject(signal?.reason)
      signal?.addEventListener('abort', onAbort, { once: true })
      client
        .command(args)
        .then(resolve, (err: Error) => reject(kvError(err)))
        .finally(() => signal?.removeEventListener('abort', onAbort))
    })

  return {
    async get(key, signal) {
      return (await command(['GET', key], signal)) as string | null
    },
    async set(key, value, write, signal) {
      const ttlSeconds = kvTtl(write)
      await command(
        ttlSeconds === undefined ? ['SET', key, value] : ['SET', key, value, 'EX', seconds(ttlSeconds)],
        signal,
      )
    },
    async incr(key, by = 1, write, signal) {
      const ttlSeconds = kvTtl(write)
      const args =
        ttlSeconds === undefined
          ? ['INCRBY', key, String(by)]
          : ['EVAL', INCR_TTL, '1', key, String(by), seconds(ttlSeconds)]
      return (await command(args, signal)) as number
    },
    async delete(key, signal) {
      return ((await command(['DEL', key], signal)) as number) > 0
    },
    close: () => client.quit(),
  }
}
