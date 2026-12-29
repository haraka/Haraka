import type { Infer, Shape } from '@haraka/config/schema'
import { canonicalDomain } from 'haraka/idna'

/** `autoconfig.ini`: what mail clients are told. Empty host names fall back to `[main] host`, then config/me. */
export const autoconfigConfigShape = {
  main: {
    /** The public host name clients connect to. */
    host: 'string=',
    /** Provider name shown by clients; empty = the mail domain. */
    name: 'string=',
    /** The HTTPS port clients reach `host` on: Autodiscover, and the default JMAP and DAV URLs. */
    https_port: { type: 'int', default: 443, min: 1, max: 65_535 },
  },
  imap: {
    /** Tell clients about IMAP. */
    enabled: 'bool=true',
    /** IMAP host name; empty: `[main] host`. */
    host: 'string=',
    /** IMAP port. */
    port: 'int=993',
    /** `implicit` (RFC 8314) or `starttls`. */
    tls: 'enum:implicit|starttls=implicit',
  },
  pop3: {
    /** Tell clients about POP3. */
    enabled: 'bool=false',
    /** POP3 host name; empty: `[main] host`. */
    host: 'string=',
    /** POP3 port. */
    port: 'int=995',
    /** `implicit` (RFC 8314) or `starttls`. */
    tls: 'enum:implicit|starttls=implicit',
  },
  submission: {
    /** Tell clients about Submission. */
    enabled: 'bool=true',
    /** Submission host name; empty: `[main] host`. */
    host: 'string=',
    /** Submission port. */
    port: 'int=465',
    /** `implicit` (RFC 8314) or `starttls`. */
    tls: 'enum:implicit|starttls=implicit',
  },
  /** STARTTLS submission (RFC 6409) beside implicit TLS (RFC 8314), for clients that only speak 587. */
  submission_starttls: {
    /** Also offer STARTTLS submission. */
    enabled: 'bool=true',
    /** STARTTLS submission port. */
    port: 'int=587',
  },
  jmap: {
    /** Tell clients about JMAP. */
    enabled: 'bool=true',
    /** The JMAP session resource; empty = `https://<host>[:<https_port>]/.well-known/jmap`. */
    url: 'string=',
  },
  dav: {
    /** Tell clients about CalDAV and CardDAV. */
    enabled: 'bool=true',
    /** The CalDAV/CardDAV context path (RFC 6764 §5); empty = `https://<host>[:<https_port>]/dav/`. */
    url: 'string=',
  },
  mta_sts: {
    /** The MTA-STS policy mode (RFC 8461) served for the domains. */
    mode: 'enum:none|testing|enforce=testing',
    /** Seconds (RFC 8461 §3.2: at most 31557600). */
    max_age: { type: 'int', default: 604_800, min: 86_400, max: 31_557_600 },
    /** MX patterns; empty = the submission/IMAP host. */
    mx: 'list=',
  },
} as const satisfies Shape

export type AutoconfigConfig = Infer<typeof autoconfigConfigShape>

export type TlsMode = 'implicit' | 'starttls'

export interface Endpoint {
  readonly host: string
  readonly port: number
  readonly tls: TlsMode
}

/** Where CalDAV and CardDAV clients start: the context path of RFC 6764 §5, resolved into its parts. */
export interface DavSettings {
  /** Always ends in `/`. */
  readonly url: string
  readonly host: string
  readonly port: number
  readonly path: string
  readonly secure: boolean
}

export interface MtaStsSettings {
  readonly mode: 'none' | 'testing' | 'enforce'
  readonly maxAge: number
  readonly mx: readonly string[]
}

/** Everything a client needs, resolved from autoconfig.ini (one source for every format and for onboard's DNS). */
export interface ClientSettings {
  readonly host: string
  readonly name: string
  readonly httpsPort: number
  readonly imap: Endpoint | null
  readonly pop3: Endpoint | null
  /** Implicit TLS first (RFC 8314 §3.3 prefers it). */
  readonly submission: readonly Endpoint[]
  readonly jmap: string | null
  readonly dav: DavSettings | null
  readonly mtaSts: MtaStsSettings
}

/** Throws on a URL that is not http(s), so a typo in autoconfig.ini fails at load. */
export function davSettings(url: string): DavSettings {
  const u = new URL(url)
  if (u.protocol !== 'https:' && u.protocol !== 'http:')
    throw new Error(`autoconfig.ini [dav] url: not http(s): ${url}`)
  const secure = u.protocol === 'https:'
  const path = u.pathname.endsWith('/') ? u.pathname : `${u.pathname}/`
  const port = Number(u.port || (secure ? 443 : 80))
  return { url: `${u.origin}${path}`, host: u.hostname.toLowerCase(), port, path, secure }
}

export function clientSettings(cfg: AutoconfigConfig, me: string): ClientSettings {
  const host = (cfg.main.host || me).toLowerCase()
  const at = (s: { enabled: boolean; host: string; port: number; tls: TlsMode }): Endpoint | null =>
    s.enabled ? { host: (s.host || host).toLowerCase(), port: s.port, tls: s.tls } : null
  const sub = at(cfg.submission)
  const submission: Endpoint[] = []
  if (sub) submission.push(sub)
  if (cfg.submission_starttls.enabled && cfg.submission_starttls.port !== sub?.port)
    submission.push({ host: sub?.host ?? host, port: cfg.submission_starttls.port, tls: 'starttls' })
  const web = `https://${host}${cfg.main.https_port === 443 ? '' : `:${cfg.main.https_port}`}`
  return {
    host,
    name: cfg.main.name,
    httpsPort: cfg.main.https_port,
    imap: at(cfg.imap),
    pop3: at(cfg.pop3),
    submission,
    jmap: cfg.jmap.enabled ? cfg.jmap.url || `${web}/.well-known/jmap` : null,
    dav: cfg.dav.enabled ? davSettings(cfg.dav.url || `${web}/dav/`) : null,
    mtaSts: {
      mode: cfg.mta_sts.mode,
      maxAge: cfg.mta_sts.max_age,
      mx: cfg.mta_sts.mx.length ? cfg.mta_sts.mx.map((m) => m.toLowerCase()) : [host],
    },
  }
}

const LOCAL_PART = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}$/

/**
 * A mailbox address with an ASCII local part and a valid domain, the domain as its A-label whatever form was typed;
 * anything else is refused before it reaches XML or a plist.
 */
export function parseAddress(value: string | null | undefined): { local: string; domain: string } | null {
  if (!value || value.length > 254) return null
  const text = value.trim()
  const at = text.lastIndexOf('@')
  const local = text.slice(0, at)
  const domain = canonicalDomain(text.slice(at + 1))
  return at > 0 && domain && LOCAL_PART.test(local) ? { local, domain } : null
}
