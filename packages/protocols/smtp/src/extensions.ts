import type { SmtpCommand } from './commands.ts'
import type { TlsInfo } from './protocol.ts'

export type ExtensionName =
  | 'STARTTLS'
  | 'AUTH'
  | 'PIPELINING'
  | 'SMTPUTF8'
  | '8BITMIME'
  | 'BINARYMIME'
  | 'SIZE'
  | 'CHUNKING'
  | 'DSN'
  | 'REQUIRETLS'
  | 'ENHANCEDSTATUSCODES'
  | 'LIMITS'
  | 'DELIVERBY'
  | 'MT-PRIORITY'

/** RFC 9422 LIMITS values this server advertises and enforces. */
export interface SmtpLimits {
  readonly MAILMAX?: number
  readonly RCPTMAX?: number
  readonly RCPTDOMAINMAX?: number
}

/** What an extension sees of the session when it decides its EHLO line. */
export interface AdvertiseSession {
  readonly tls: TlsInfo | null
  readonly remote: { readonly ip: string }
}

export interface ParamRule {
  /** Upper-case ESMTP keyword, e.g. `SIZE`, `BODY`, `RET`, `ENVID`, `NOTIFY`, `ORCPT`, `REQUIRETLS`, `SMTPUTF8`. */
  readonly name: string
  readonly on: 'MAIL' | 'RCPT'
  /** Null when valid; otherwise the reply text for a 501/555. */
  validate(value: string | true): string | null
}

/**
 * An ESMTP extension: what it advertises, which parameters and commands it adds. The server engine accepts a
 * parameter only when the extension that owns it was advertised in this session (RFC 5321 §4.1.1.11, 555 otherwise).
 */
export interface SmtpExtension {
  readonly name: ExtensionName | (string & {})
  /** The EHLO line after the keyword (`SIZE 26214400` → `'26214400'`), `''` for none, null to not advertise now. */
  advertise(session: AdvertiseSession): string | null
  readonly params?: readonly ParamRule[]
  readonly commands?: readonly SmtpCommand['verb'][]
  /** Server engines also learn modes from extensions: CHUNKING enables BDAT framing, PIPELINING relaxes sync checks. */
  readonly framing?: 'bdat' | 'pipelining'
}

export interface ExtensionRegistry {
  register(ext: SmtpExtension): void
  get(name: string): SmtpExtension | undefined
  /** In EHLO order. */
  list(): readonly SmtpExtension[]
}

/** A peer's EHLO answer as the client engine parsed it. Keys upper-case; values are the rest of the line, split on spaces. */
export type PeerCapabilities = ReadonlyMap<string, readonly string[]>
