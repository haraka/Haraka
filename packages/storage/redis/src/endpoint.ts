export interface RedisEndpointOptions {
  /** `redis://[user[:password]@]host[:port][/db]`; or give `host`/`port`/`password`/`db` */
  readonly url?: string
  readonly host?: string
  readonly port?: number
  readonly username?: string
  readonly password?: string
  /** The database `createRedisClient` SELECTs; pub/sub channels belong to no database. */
  readonly db?: number
}

/** where and as whom to connect: `url` wins over `host`/`port`/`username`/`password` */
export function redisEndpoint(opts: RedisEndpointOptions) {
  const url = opts.url ? new URL(opts.url) : undefined
  // the client speaks plain TCP: a rediss:// URL would send AUTH's password unencrypted
  if (url && url.protocol !== 'redis:') throw new Error(`redis URL ${url.protocol}// is not supported, only redis://`)
  return {
    host: url?.hostname || opts.host || '127.0.0.1',
    port: Number(url?.port || opts.port || 6379),
    username: url?.username ? decodeURIComponent(url.username) : opts.username,
    password: url?.password ? decodeURIComponent(url.password) : opts.password,
    db: url?.pathname.slice(1) ? Number(url.pathname.slice(1)) : opts.db,
  }
}
