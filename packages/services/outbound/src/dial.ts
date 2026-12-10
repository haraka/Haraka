import type { Logger } from '@haraka/core'
import { createWireDriver, type DriverConnection, type ProtocolHandler, type TlsOptions } from '@haraka/wire'

export interface DialTarget {
  /** The address dialled. */
  readonly ip: string
  readonly port: number
  /** SNI and the certificate name check: the MX or relay host name. */
  readonly servername: string
  readonly localAddress?: string
  /** `starttls`: plaintext first, STARTTLS when the policy asks; `implicit`: TLS before the greeting (RFC 8314). */
  readonly tls: TlsOptions
  readonly connectTimeoutMs: number
}

export type Dialer = <In, Ev>(
  target: DialTarget,
  handler: ProtocolHandler<In, Ev>,
  log: Logger,
  signal?: AbortSignal,
) => Promise<DriverConnection<In>>

const driver = createWireDriver()

/** Dials through the wire driver with a connect timeout; the timeout stops applying once the socket is connected. */
export const socketDialer: Dialer = async (target, handler, log, signal) => {
  const connecting = new AbortController()
  const timer = setTimeout(
    () => connecting.abort(Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' })),
    target.connectTimeoutMs,
  )
  const onAbort = () => connecting.abort(signal?.reason)
  if (signal?.aborted) onAbort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    return await driver.connect(
      {
        host: target.ip,
        port: target.port,
        servername: target.servername,
        ...(target.localAddress && { localAddress: target.localAddress }),
        tls: target.tls,
      },
      handler,
      log,
      connecting.signal,
    )
  } finally {
    clearTimeout(timer)
  }
}
