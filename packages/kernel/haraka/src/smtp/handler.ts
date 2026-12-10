import type { TlsInfo } from '@haraka/core'
import {
  createServerEngine,
  type SmtpServerEvent,
  type SmtpServerInput,
  type SmtpServerOptions,
  TOO_MANY_CONNECTIONS,
} from '@haraka/smtp'
import type { DriverConnection, Engine, EngineAction, ProtocolHandler, TransportEvent } from '@haraka/wire'
import { SessionDriver, type SessionEvent, type SmtpRuntime } from './session.ts'

/**
 * The driver tells only the engine that STARTTLS finished; the session needs the TLS facts too (Received, AUTH
 * mechanisms, SCRAM-PLUS). This wrapper hands them on as a `tls` event ahead of the engine's own actions.
 */
export function withTlsEvents(engine: Engine<SmtpServerInput, SmtpServerEvent>): Engine<SmtpServerInput, SessionEvent> {
  return {
    push: (bytes) => engine.push(bytes),
    submit: (input) => engine.submit(input),
    transport(event: TransportEvent): readonly EngineAction<SessionEvent>[] {
      const actions = engine.transport(event)
      if (event.type !== 'tls-established') return actions
      const tls: TlsInfo = event.tls
      return [{ type: 'event', event: { type: 'tls', tls } }, ...actions]
    },
    get buffered() {
      return engine.buffered
    },
  }
}

/** The SMTP protocol handler for one listener: one `SessionDriver` per connection. */
export function createSmtpHandler(
  rt: SmtpRuntime,
  engine: SmtpServerOptions,
  track: { open(driver: SessionDriver): void; close(driver: SessionDriver): void },
): ProtocolHandler<SmtpServerInput, SessionEvent> {
  const drivers = new WeakMap<DriverConnection<SmtpServerInput>, SessionDriver>()
  return {
    createEngine: () => withTlsEvents(createServerEngine(engine)),
    refuse: () => Buffer.from(TOO_MANY_CONNECTIONS),
    onOpen(conn) {
      const driver = new SessionDriver(rt, conn)
      drivers.set(conn, driver)
      track.open(driver)
      return driver.open()
    },
    onEvent(event, conn) {
      return (drivers.get(conn) as SessionDriver).onEvent(event)
    },
    async onClose(conn) {
      const driver = drivers.get(conn)
      await (driver as SessionDriver).closed()
      track.close(driver as SessionDriver)
    },
  }
}
