import { type Infer, type Shape, schema } from '@haraka/config/schema'

/**
 * `redis.ini`, the file of v3's haraka-plugin-redis: `[server]` over `[opts]` for each key. Plugins reach it through
 * `redisServiceRef`, which connects on the first command.
 */
export const redisConfigShape = {
  server: {
    /** Redis or Valkey host. */
    host: 'string=127.0.0.1',
    port: 'int=6379',
    /** The database to SELECT (v3: `database`, also read). Unset: 0. */
    db: 'int?',
    database: 'int?',
    /** Redis ACL user. Unset: the default user. */
    username: 'string?',
    password: 'secret?',
  },
  opts: {
    /** Where v3 puts the password and database; `[server]` wins. */
    username: 'string?',
    password: 'secret?',
    db: 'int?',
    database: 'int?',
  },
} as const satisfies Shape

export type RedisConfig = Infer<typeof redisConfigShape>

export const redisConfigSchema = schema(redisConfigShape)

/** The connection a config names: `[server]` keys, then `[opts]`, v3's order. Plain TCP only. */
export function redisEndpointOf({ server, opts }: RedisConfig) {
  return {
    host: server.host,
    port: server.port,
    db: server.db ?? server.database ?? opts.db ?? opts.database ?? undefined,
    // v3 ships `password=` as an example line; an empty one sends no AUTH
    username: server.username || opts.username || undefined,
    password: server.password || opts.password || undefined,
  }
}
