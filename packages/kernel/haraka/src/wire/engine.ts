import type { ProxyInfo, TlsInfo } from '#core'

export type { Engine, EngineAction, TimerName, TransportEvent } from '@haraka/smtp/protocol'

/** What the driver learned before the engine saw a byte. */
export interface ConnectionInfo {
  readonly remote: { readonly ip: string; readonly port: number }
  readonly local: { readonly ip: string; readonly port: number }
  readonly proxy: ProxyInfo | null
  readonly tls: TlsInfo | null
}
