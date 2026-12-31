import { createServiceRef, HarakaError, type Logger } from '#core'
import type { ConfigHandle } from '@haraka/config/schema'
import { createRedisClient, type RawRedisClient } from './client.ts'
import { type RedisConfig, redisEndpointOf } from './config.ts'
import { RespError, type RespValue } from './resp.ts'

/** A reply as Redis sends it: a string, an integer, null, or an array of them. */
export type RedisReply = RespValue

/** What a command takes for a value; Redis stores it as a string. */
export type RedisValue = string | number

interface Spec<A extends unknown[], R> {
  readonly args: (...args: A) => string[]
  readonly reply: (raw: RespValue) => R
}

const spec = <A extends unknown[], R>(args: Spec<A, R>['args'], reply: Spec<A, R>['reply']): Spec<A, R> => ({
  args,
  reply,
})

const text = (raw: RespValue) => raw as string | null
const integer = (raw: RespValue) => raw as number
const done = () => undefined
const flag = (raw: RespValue) => raw === 1
const strings = (raw: RespValue) => raw as (string | null)[]
const record = (raw: RespValue) => {
  const pairs = raw as string[]
  const out: Record<string, string> = {}
  for (let i = 0; i < pairs.length; i += 2) out[pairs[i] as string] = pairs[i + 1] as string
  return out
}

/** One entry per typed command: the client runs it alone, `multi()` queues it. */
const commands = {
  /** The value, or null when the key does not exist. */
  get: spec((key: string) => ['GET', key], text),
  /** Sets the key; with `ttlSeconds` it expires after that many whole seconds. */
  set: spec(
    (key: string, value: RedisValue, ttlSeconds?: number) =>
      ttlSeconds === undefined ? ['SET', key, String(value)] : ['SET', key, String(value), 'EX', String(ttlSeconds)],
    done,
  ),
  /** The number of keys deleted. */
  del: spec((...keys: string[]) => ['DEL', ...keys], integer),
  /** INCRBY: the new value. A missing key counts from 0; a negative `by` subtracts. It sets no expiry. */
  incr: spec((key: string, by = 1) => ['INCRBY', key, String(by)], integer),
  /** Expires the key after `seconds`; false when the key does not exist. */
  expire: spec((key: string, seconds: number) => ['EXPIRE', key, String(seconds)], flag),
  /** Seconds left; -1 when the key has no expiry, -2 when it does not exist. */
  ttl: spec((key: string) => ['TTL', key], integer),
  /** The value of each key, null for a missing one, in order. */
  mget: spec((...keys: string[]) => ['MGET', ...keys], strings),
  /** The value of a hash field, or null. */
  hget: spec((key: string, field: string) => ['HGET', key, field], text),
  /** Sets the fields of a hash; the number of fields that are new. */
  hset: spec(
    (key: string, fields: Readonly<Record<string, RedisValue>>) => [
      'HSET',
      key,
      ...Object.entries(fields).flatMap(([field, value]) => [field, String(value)]),
    ],
    integer,
  ),
  /** Every field of a hash; `{}` when the key does not exist. */
  hgetall: spec((key: string) => ['HGETALL', key], record),
  /** HINCRBY: the new value of the field. */
  hincrby: spec((key: string, field: string, by = 1) => ['HINCRBY', key, field, String(by)], integer),
  /** The number of fields deleted. */
  hdel: spec((key: string, ...fields: string[]) => ['HDEL', key, ...fields], integer),
}

type Commands = typeof commands

type Typed = {
  [K in keyof Commands]: Commands[K] extends Spec<infer A, infer R> ? (...args: A) => Promise<R> : never
}

type Queued<Replies extends unknown[]> = {
  [K in keyof Commands]: Commands[K] extends Spec<infer A, infer R>
    ? (...args: A) => RedisMulti<[...Replies, R]>
    : never
}

/**
 * A transaction: Redis runs the queued commands one after another with no other client's command between them
 * (MULTI/EXEC). It is not a rollback: when one command fails, the others have run.
 */
export type RedisMulti<Replies extends unknown[] = []> = Queued<Replies> & {
  /** A command without a typed method. Its reply is raw. */
  command(args: readonly RedisValue[]): RedisMulti<[...Replies, RedisReply]>
  /** Sends the transaction; the replies are in queue order. Rejects when a command's reply is an error. Use once. */
  exec(): Promise<Replies>
}

/**
 * Redis or Valkey for a plugin: `env.services.get(redisServiceRef)`. Values are strings, as stored; a number goes in as
 * its decimal text, and no command parses JSON.
 *
 * A command rejects with a `HarakaError`: `REDIS_COMMAND` (not temporary) when Redis answered with an error, such as a
 * wrong type or a syntax error; `REDIS_UNAVAILABLE` (temporary) when there is no connection, the server dropped it, or
 * the reply took longer than five seconds. A command in flight when the connection drops fails, and Redis may have
 * applied it. The server reconnects with a growing delay; commands fail at once while it waits.
 */
export type RedisClient = Typed & {
  /** Any command with a reply, e.g. `command(['ZADD', key, score, member])`. */
  command(args: readonly RedisValue[]): Promise<RedisReply>
  /** A transaction over the same connection. */
  multi(): RedisMulti
}

/** One client per process: a worker has its own connection. Configured by `redis.ini`, connected by the first command. */
export const redisServiceRef = createServiceRef<RedisClient>('core.redis')

export interface RedisService {
  readonly client: RedisClient
  /** Sends QUIT after the commands in flight; later commands fail. Resolves at once when nothing connected. */
  close(): Promise<void>
}

/**
 * The client of `redis.ini`. It opens no connection before the first command. A reload that changes the endpoint
 * drops the connection after its commands in flight, and the next command connects to the new one.
 */
export function createRedisService(config: ConfigHandle<RedisConfig>, log: Logger): RedisService {
  let open: { readonly raw: RawRedisClient; readonly endpoint: string } | undefined
  let closed = false
  const where = () => {
    const { host, port } = redisEndpointOf(config.current().value)
    return `${host}:${port}`
  }

  const unsubscribe = config.subscribe((next) => {
    if (open === undefined || JSON.stringify(redisEndpointOf(next.value)) === open.endpoint) return
    const old = open.raw
    open = undefined
    void old.quit()
  })

  const connection = (): RawRedisClient => {
    if (closed) throw new HarakaError('REDIS_UNAVAILABLE', 'redis: the server has shut down')
    if (open) return open.raw
    const endpoint = redisEndpointOf(config.current().value)
    const raw = createRedisClient({ ...endpoint, reconnect: {}, logger: log, logPrefix: 'redis' })
    open = { raw, endpoint: JSON.stringify(endpoint) }
    return raw
  }

  const fail = (err: Error, at: string) =>
    err instanceof RespError
      ? new HarakaError('REDIS_COMMAND', `redis ${at}: ${err.message}`, { cause: err })
      : err instanceof HarakaError
        ? err
        : new HarakaError('REDIS_UNAVAILABLE', `redis ${at} unavailable: ${err.message}`, {
            temporary: true,
            cause: err,
          })

  const send = (args: readonly RedisValue[]): Promise<RespValue> => {
    const at = where()
    try {
      return connection()
        .command(args.map(String))
        .catch((err: Error) => {
          throw fail(err, at)
        })
    } catch (err) {
      return Promise.reject(fail(err as Error, at))
    }
  }

  const transaction = async (queued: readonly { args: string[]; reply: (raw: RespValue) => unknown }[]) => {
    if (queued.length === 0) return []
    const at = where()
    try {
      // one synchronous run: no other command is written between MULTI and EXEC
      const raw = connection()
      const sent = [['MULTI'], ...queued.map((q) => q.args), ['EXEC']].map((args) => raw.command(args))
      const exec = (await Promise.all(sent)).at(-1) as RespValue[] | null
      if (exec === null) throw new HarakaError('REDIS_COMMAND', `redis ${at}: transaction aborted`)
      return exec.map((reply, i) => {
        if (reply instanceof RespError) throw reply
        return (queued[i] as { reply: (raw: RespValue) => unknown }).reply(reply)
      })
    } catch (err) {
      throw fail(err as Error, at)
    }
  }

  const multi = (): RedisMulti => {
    const queued: { args: string[]; reply: (raw: RespValue) => unknown }[] = []
    let sent = false
    const chain: Record<string, unknown> = {
      command(args: readonly RedisValue[]) {
        queued.push({ args: args.map(String), reply: (raw) => raw })
        return chain
      },
      exec() {
        if (sent) return Promise.reject(new Error('redis: a transaction can be sent once'))
        sent = true
        return transaction(queued)
      },
    }
    for (const [name, { args, reply }] of Object.entries(commands)) {
      chain[name] = (...a: never[]) => {
        queued.push({ args: (args as (...x: never[]) => string[])(...a), reply })
        return chain
      }
    }
    return chain as RedisMulti
  }

  const client: Record<string, unknown> = { command: send, multi }
  for (const [name, { args, reply }] of Object.entries(commands)) {
    client[name] = async (...a: never[]) => reply(await send((args as (...x: never[]) => string[])(...a)))
  }

  return {
    client: client as RedisClient,
    async close() {
      closed = true
      unsubscribe()
      await open?.raw.quit()
    },
  }
}
