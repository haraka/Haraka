import { publishDiagnostic } from 'haraka/core'
import type { SaslService } from '@haraka/auth'
import type { BanService } from 'haraka/ban'
import type { StoreService } from 'haraka-suite/store'
import type { DriverConnection, ProtocolHandler } from 'haraka/wire'
import { MIN_AUTOLOGOUT_MS, type Pop3Config } from './config.ts'
import { type Pop3Event, type Pop3Input, Pop3Engine } from './engine.ts'
import { createPop3Shared, type Pop3Shared, Pop3Session } from './session.ts'

export interface Pop3HandlerOptions {
  readonly sasl: SaslService
  readonly store: StoreService
  /** Read per connection, so a reloaded `pop3.ini` applies to the next session. */
  readonly config: () => Pop3Config
  /** True for the plaintext listener of a STARTTLS-capable driver; false for implicit TLS (995) and plain-only. */
  readonly starttls: boolean
  /** Shared between the listeners of one service: the per-IP count and the `exclusive` lock. */
  readonly shared?: Pop3Shared
  readonly ban?: BanService
}

/** Binds the POP3 engine and session to the wire driver. */
export function createPop3Handler(opts: Pop3HandlerOptions): ProtocolHandler<Pop3Input, Pop3Event> {
  const shared = opts.shared ?? createPop3Shared()
  const sessions = new WeakMap<DriverConnection<Pop3Input>, Pop3Session>()
  const openedAt = new WeakMap<DriverConnection<Pop3Input>, number>()
  return {
    refuse: () => Buffer.from('-ERR [SYS/TEMP] Too many connections\r\n'),
    createEngine() {
      const { limits, timeouts } = opts.config()
      return new Pop3Engine({
        maxLine: limits.max_line,
        maxAuthLine: limits.max_auth_line,
        preAuthMs: timeouts.pre_auth,
        idleMs: Math.max(timeouts.autologout, MIN_AUTOLOGOUT_MS),
      })
    },
    onOpen(conn) {
      const config = opts.config()
      const ip = conn.info.remote.ip
      openedAt.set(conn, performance.now())
      publishDiagnostic('haraka:session:start', { session: conn.id, protocol: 'pop3' })
      const count = (shared.ips.get(ip) ?? 0) + 1
      shared.ips.set(ip, count)
      const limit = config.limits.sessions_per_ip
      if (limit > 0 && count > limit) {
        conn.log.notice(`${count} sessions from ${ip}; limit ${limit}`)
        publishDiagnostic('haraka:listener:refused', { protocol: 'pop3', reason: 'max_connections_per_ip' })
        conn.submit({ type: 'close', reply: { ok: false, code: 'SYS/TEMP', text: 'Too many connections' } })
        return
      }
      const session = new Pop3Session(conn, {
        sasl: opts.sasl,
        store: opts.store,
        config,
        starttls: opts.starttls,
        shared,
        ...(opts.ban ? { ban: opts.ban } : {}),
      })
      sessions.set(conn, session)
      return session.greet()
    },
    onEvent(event, conn) {
      return sessions.get(conn)?.handle(event)
    },
    onClose(conn) {
      if (openedAt.has(conn))
        publishDiagnostic('haraka:session:end', {
          session: conn.id,
          protocol: 'pop3',
          durationMs: Math.max(0, performance.now() - (openedAt.get(conn) ?? performance.now())),
        })
      const ip = conn.info.remote.ip
      const count = (shared.ips.get(ip) ?? 1) - 1
      if (count > 0) shared.ips.set(ip, count)
      else shared.ips.delete(ip)
    },
  }
}
