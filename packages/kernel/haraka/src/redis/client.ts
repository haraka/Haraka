import net from 'node:net'
import { type RedisEndpointOptions, redisEndpoint } from './endpoint.ts'
import { createRespParser, encodeCommand, RespError, type RespValue } from './resp.ts'

/** What the client logs; a `haraka/core` Logger fits. */
export interface RedisLog {
  info(message: string): void
  warn(message: string): void
  error(message: string, err?: Error): void
}

export interface RedisClientOptions extends RedisEndpointOptions {
  /**
   * Keeps one connection up: connects at once, and after a drop again after `minDelayMs`, doubling per failed attempt
   * up to `maxDelayMs` (defaults 100 and 5000). While it is down between attempts, a command fails at once.
   */
  readonly reconnect?: { readonly minDelayMs?: number; readonly maxDelayMs?: number }
  /** Gets connects, drops and their causes; each line starts with `logPrefix` (default `redis`). */
  readonly logger?: RedisLog
  readonly logPrefix?: string
  /**
   * A connect, or a command without a reply, may take this long (default 5000); then the connection is dropped and
   * its commands fail. An idle connection stays.
   */
  readonly timeoutMs?: number
}

/**
 * Redis (or Valkey) commands with replies. Without `reconnect`, one connection made on the first command and again
 * on the first one after it drops: a caller that retries anyway (a poll) needs no reconnect loop.
 */
export interface RawRedisClient {
  /**
   * The reply; rejects with a `RespError` for the command's error reply, else with an `Error` when the connection
   * fails (a refused AUTH or SELECT, a protocol violation, a drop) or the client is closed.
   */
  command(args: readonly string[]): Promise<RespValue>
  /** Closes the connection, failing the commands in flight; resolves once it is closed. */
  close(): Promise<void>
  /** Sends QUIT after the commands in flight (closes at once while AUTH or SELECT is pending); resolves once closed. */
  quit(): Promise<void>
}

interface Waiter {
  resolve(value: RespValue): void
  reject(err: Error): void
}

interface Connection {
  readonly socket: net.Socket
  /** AUTH and SELECT succeeded */
  ready: boolean
  send(args: readonly string[]): Promise<RespValue>
}

const ignore = () => undefined

export function createRedisClient(opts: RedisClientOptions = {}): RawRedisClient {
  const { host, port, username, password, db } = redisEndpoint(opts)
  const { reconnect, logger } = opts
  const prefix = opts.logPrefix ?? 'redis'
  const where = `${host}:${port}`
  const timeoutMs = opts.timeoutMs ?? 5000
  const handshake: string[][] = []
  if (password !== undefined) handshake.push(username ? ['AUTH', username, password] : ['AUTH', password])
  if (db !== undefined) handshake.push(['SELECT', String(db)])
  let current: Connection | null = null
  let closed = false
  let attempt = 0
  let retry: NodeJS.Timeout | undefined

  const connect = (): Connection => {
    const socket = net.connect(port, host)
    const waiters: Waiter[] = []
    // commands wait for AUTH and SELECT: behind a refused SELECT they would run in database 0
    const held: [readonly string[], Waiter][] = []
    const parse = createRespParser()
    let failure: Error | undefined
    const conn: Connection = {
      socket,
      ready: false,
      send: (args) =>
        new Promise((resolve, reject) => {
          if (conn.ready) write(args, { resolve, reject })
          else held.push([args, { resolve, reject }])
        }),
    }
    // a connection failure rejects as a plain Error, so a RespError always means the command's own error reply
    const fail = (message: string, cause: Error) => socket.destroy(new Error(`redis: ${message}`, { cause }))
    socket.setNoDelay(true)
    // replies come in order, so one late reply holds up every command behind it on this connection
    socket.setTimeout(timeoutMs, () => {
      if (conn.ready && waiters.length === 0) return
      fail(`timed out after ${timeoutMs} ms`, new Error('redis timeout'))
    })
    socket.on('data', (chunk) => {
      try {
        for (const value of parse(chunk)) {
          if (socket.destroyed) return
          const w = waiters.shift()
          if (w === undefined) {
            logger?.error(`${prefix}: unexpected reply from ${where}; reconnecting`)
            socket.destroy(new Error('redis: unexpected reply'))
            return
          }
          if (value instanceof RespError) w.reject(value)
          else w.resolve(value)
        }
      } catch (err) {
        logger?.error(`${prefix}: protocol error from ${where}; reconnecting`, err as Error)
        fail((err as Error).message, err as Error)
      }
    })
    socket.on('error', (err) => {
      failure ??= err
    })
    socket.on('close', () => {
      if (current === conn) current = null
      const err = failure ?? new Error('redis connection closed')
      for (const w of waiters.splice(0)) w.reject(err)
      for (const [, w] of held.splice(0)) w.reject(err)
      if (closed || !reconnect) return
      const delay = Math.min(reconnect.maxDelayMs ?? 5000, (reconnect.minDelayMs ?? 100) * 2 ** attempt++)
      const why = failure === undefined ? '' : ` (${failure.message})`
      logger?.warn(`${prefix}: connection to ${where} lost${why}; retrying in ${delay}ms`)
      retry = setTimeout(() => {
        current = connect()
      }, delay)
      retry.unref()
    })
    const write = (args: readonly string[], w: Waiter) => {
      waiters.push(w)
      socket.write(encodeCommand(args))
    }
    const ready = () => {
      conn.ready = true
      attempt = 0
      logger?.info(`${prefix}: connected to ${where}`)
      for (const [args, w] of held.splice(0)) write(args, w)
    }
    const refused = (err: Error) => {
      // the close after a refusal fails the rest of the handshake too
      if (socket.destroyed) return
      logger?.error(`${prefix}: handshake with ${where} failed: ${err.message}`)
      fail(`handshake failed: ${err.message}`, err)
    }
    for (const [i, args] of handshake.entries())
      write(args, { resolve: i === handshake.length - 1 ? ready : ignore, reject: refused })
    if (handshake.length === 0) socket.once('connect', ready)
    return conn
  }

  if (reconnect) current = connect()

  const stop = () => {
    closed = true
    clearTimeout(retry)
    const conn = current
    return conn && new Promise<void>((resolve) => conn.socket.once('close', () => resolve()))
  }

  return {
    command(args) {
      if (closed) return Promise.reject(new Error('redis client closed'))
      // dropped, its 'close' not yet emitted
      if (current?.socket.destroyed) current = null
      if (reconnect && current === null) return Promise.reject(new Error(`redis: ${where} is unreachable`))
      current ??= connect()
      return current.send(args)
    },
    async close() {
      const conn = current
      const gone = stop()
      conn?.socket.destroy()
      await gone
    },
    async quit() {
      const conn = current
      const gone = stop()
      if (conn?.ready) conn.send(['QUIT']).catch(ignore)
      else conn?.socket.destroy()
      await gone
    },
  }
}
