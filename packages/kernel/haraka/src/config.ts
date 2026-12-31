/** Internal to Haraka's own packages; may change in any release. Plugins import from 'haraka'. */
import { statSync } from 'node:fs'
import { isIPv6 } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { domainToASCII } from 'node:url'
import { type ConfigLoader, type Infer, preprocess, schema, v3True } from '@haraka/config/schema'
import { HarakaError, type ListenerName, type LogFormat, type LogLevel } from '#core'
import type { AuthPolicy } from '#sasl'
import { lineOf } from './config-check.ts'
import { DEFAULT_MAX_CONNECTIONS, DEFAULT_MAX_CONNECTIONS_PER_IP } from './service.ts'

/**
 * The directory the server reads config from: `<root>/config`, or the root itself when it has none; library mode:
 * `./config`. A root the user may not read hides its config/, so only ENOENT means there is none.
 */
export function configDirOf(root: string | null): string {
  if (root === null) return path.resolve('config')
  const sub = path.join(root, 'config')
  try {
    statSync(sub)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return root
  }
  return sub
}

/** `smtp.ini [main]` and the sections every listener shares (00 §3.2.6, v3 smtp.ini + connection.ini). */
export const smtpShape = {
  main: {
    /** 0: one process (the default for small installs); N: N workers; `cpus`: one per CPU (00 §3.2.6). */
    nodes: 'string=0',
    /** Graceful drain on SIGTERM: sessions get this long to finish. */
    drain_timeout: 'duration=30s',
    /** Largest message accepted (the SIZE extension); larger ones get 552 5.3.4. */
    max_message_bytes: 'bytes=25MB',
    /** Message bodies held in memory by all SMTP sessions of a process; past it, 452 at end of data (0: no limit). */
    max_message_memory: 'bytes=512MB',
    /** A message with more Received header fields is refused as a mail loop (550 5.4.6). */
    max_received: 'int=100',
    /**
     * RCPT commands per transaction, refused ones included, then 452 4.5.3 (RFC 5321 §4.5.3.1.10: at least 100; RFC
     * 9422 RCPTMAX); LMTP-in too; 0 no limit.
     */
    max_recipients: { type: 'int', default: 1000, min: 0 },
    /**
     * Parse MAIL FROM and RCPT TO in postel mode: a local part and a path up to the 998-octet text line of RFC 5321
     * §4.5.3.1.6 (§4.5.3.1.1 and §4.5.3.1.3 say 64 and 256), so bounces to this server's SRS senders and to ESP bounce
     * addresses (Resend, SES) are accepted, and an `[IPv6:…]` literal that is no address. The rest of the grammar stays
     * strict. v3 3.5 read its `connection.ini [main] postel` for the same mode and defaulted to false; an explicit
     * `postel=false` in either file turns it off.
     */
    postel: 'bool=true',
    /** The 220 greeting text after the host name. */
    banner: 'string=ESMTP Haraka v4 ready',
    /** v3 `rcpt_to.in_host_list` without the plugin: domains accepted when no directory service is installed. */
    host_list: 'list=',
    /**
     * Where `RCPT TO:<Postmaster>`, with no domain, goes (RFC 5321 §4.5.1); unset: postmaster@ the local domain set up
     * first (the directory's earliest, else the first host_list name), else `postmaster@<me>`. Core accepts it unless a
     * rcpt plugin or the directory refuses it, so the queue must be able to deliver to it.
     */
    postmaster: 'string?',
    /** Plugin phase deadline (v3 `plugin_timeout`). */
    plugin_timeout: 'duration=30s',
    /** The protocol bare-LF rule (2026 smuggling defence): reject, or normalise to CRLF. */
    bare_lf: 'enum:reject|normalise=reject',
    /**
     * A HELO/EHLO name that is no host name or address literal (copiers send `printer.123`): 501, or with `accept` the
     * client's address literal stands in, as on ports 587 and 465 (v3 #3724).
     */
    invalid_helo: 'enum:reject|accept=reject',
    /** 5xx replies to the client before 421 and a close; 0 no limit. */
    max_errors: 'int=10',
    /** The greeting waits this long; a client that sends before it is logged as an early talker (`early=Y`). */
    early_talker_delay: 'duration=0ms',
    /** A session with no client input for this long is closed (421). */
    idle_timeout: 'duration=5m',
    /**
     * Recent transactions `haraka explain` can still show after their session ended (00 §6); fewer when they average
     * more than 50 decisions and changes.
     */
    explain_keep: 'int=10000',
  },
  headers: {
    /** Add a Received header field to each accepted message. */
    add_received: 'bool=true',
    /**
     * Rename every arriving Authentication-Results field to Original-Authentication-Results. Those claiming this server
     * (its authserv-id) are renamed also when off.
     */
    clean_auth_results: 'bool=true',
  },
  xclient: {
    /** CIDRs allowed to send XCLIENT; empty disables it. */
    hosts: 'list=',
  },
} as const

export type SmtpConfig = Infer<typeof smtpShape>
export const smtpSchema = schema(smtpShape)

type Sections = Record<string, Record<string, unknown>>

/** `v3` values under the input's keys, where the input (the file or an env override) does not set them. */
function underV3(input: unknown, v3: Sections): Sections {
  const out: Sections = { ...(input as Sections | undefined) }
  for (const [section, keys] of Object.entries(v3)) {
    const set = Object.entries(keys).filter(([, v]) => v !== undefined && v !== null)
    out[section] = { ...Object.fromEntries(set), ...out[section] }
  }
  return out
}

/**
 * smtp.ini, with v3's settings for the keys it does not set (v3-to-v4.md, Config mapping): its own `inactivity_timeout`
 * and `force_shutdown_timeout`, connection.ini and `config/plugin_timeout`.
 */
export async function readSmtpConfig(loader: ConfigLoader): Promise<SmtpConfig> {
  const text = (await loader.raw('smtp.ini', 'binary')) as Buffer | null | undefined
  refuseV3User((await loader.raw('smtp.ini', 'ini')) as Sections | null | undefined, text?.toString('utf8') ?? '')
  const conn = (await loader.load('connection.ini', connectionSchema)).current().value
  const pluginTimeout = await loader.raw('plugin_timeout', 'value')
  const withV3 = (input: unknown) => {
    const main = (input as Sections | undefined)?.main ?? {}
    return underV3(input, {
      main: {
        plugin_timeout: pluginTimeout,
        // v3 read 0 (and garbage) as its default, 300 s
        idle_timeout: Number(main.inactivity_timeout) > 0 ? main.inactivity_timeout : null,
        drain_timeout: main.force_shutdown_timeout,
        max_message_bytes: conn.max.bytes,
        max_received: conn.headers.max_received,
        max_recipients: conn.max.rcpts,
        postmaster: conn.main.postmaster,
        postel: v3Bool(conn.main.postel),
        banner: v3Banner(conn),
      },
      headers: {
        add_received: v3Bool(conn.headers.add_received),
        clean_auth_results: v3Bool(conn.headers.clean_auth_results),
      },
    })
  }
  return (await loader.load('smtp.ini', preprocess(smtpSchema, withV3))).current().value
}

/** v3 switched to `[main] user` and `group` after binding; v4 never does, so a v3 start as root would stay root. */
function refuseV3User(sections: Sections | null | undefined, text: string): void {
  const main = sections?.main ?? {}
  const keys = ['user', 'group'].filter((k) => Object.hasOwn(main, k))
  if (keys.length === 0) return
  const line = lineOf(text, 'main', keys[0])
  throw new HarakaError(
    'CONFIG_INVALID',
    `smtp.ini${line === undefined ? '' : ` line ${line}`}: [main] ${keys.join(', ')}: v4 does not drop privileges; remove ${keys.length > 1 ? 'them' : 'it'} and run Haraka as that user (systemd User=, AmbientCapabilities=CAP_NET_BIND_SERVICE)`,
  )
}

/** v3's greeting after the host name (connection.js); null: v4's own. */
function v3Banner(conn: ConnectionConfig): string | null {
  const [first, ...rest] = conn.message.greeting
  if (first !== undefined) return [`ESMTP ${first}`, ...rest].join('\n')
  return conn.headers.show_version === null || v3True(conn.headers.show_version) ? null : 'ESMTP Haraka ready'
}

const v3Bool = (value: string | null) => (value === null ? null : v3True(value))

/** v3 `connection.ini` keys v4 reads; the optional ones are read for the smtp.ini key they map to (`readSmtpConfig`). */
export const connectionShape = {
  main: {
    /** Body bytes kept in memory; past them the body goes to an encrypted spool file. -1: never (v3 message-stream). */
    spool_after: 'int=26214400',
    /** Where spool files are made; they are unlinked as soon as they are open. Default: the OS temp directory. */
    spool_dir: 'string?',
    /** v3; read as smtp.ini `[main] postmaster` when that is unset. */
    postmaster: 'string?',
    /** v3; read as smtp.ini `[main] postel` when that is unset. */
    postel: 'string?',
  },
  /** Booleans read as v3 read them (`v3True`). */
  headers: {
    /** v3; read as smtp.ini `[headers] add_received` when that is unset. */
    add_received: 'string?',
    /** v3; read as smtp.ini `[headers] clean_auth_results` when that is unset. */
    clean_auth_results: 'string?',
    /** v3; read as smtp.ini `[main] max_received` when that is unset. */
    max_received: 'int?',
    /** false: v4's default banner names no version. */
    show_version: 'string?',
  },
  max: {
    /** v3; read as smtp.ini `[main] max_message_bytes` when that is unset. */
    bytes: 'bytes?',
    /** Command line limit, then 421 and a close (RFC 5321 §4.5.3.1.4: at least 512). Bounded: the line is held in memory. */
    line_length: { type: 'int', default: 512, min: 512, max: 65536 },
    /**
     * Longer DATA lines are wrapped (`CRLF SP` inserted), as Sendmail and v3 do. Counts the CRLF, not a stuffed dot;
     * 1000 is the RFC 5321 §4.5.3.1.6 text line limit.
     */
    data_line_length: { type: 'int', default: 1000, min: 3 },
    /** The most targets one recipient may expand to, nested aliases counted; 0 turns expansion off. */
    rcpt_targets: { type: 'int', default: 5, min: 0 },
    /** v3; read as smtp.ini `[main] max_recipients` when that is unset. */
    rcpts: { type: 'int', optional: true, min: 0 },
  },
  message: {
    /** Lines of the 220 greeting after `<host> ESMTP`. */
    greeting: 'list=',
    /** The text of the HELO/EHLO reply after the host name. */
    helo: 'string=Haraka is at your service.',
    /** The text of the 221 reply to QUIT. */
    close: 'string=closing connection. Have a jolly good day.',
  },
  uuid: {
    /** Characters of the session id, in parentheses, after the first greeting line; 0 none. */
    banner_chars: 'int=0',
  },
} as const
export type ConnectionConfig = Infer<typeof connectionShape>
export const connectionSchema = schema(connectionShape)

/** One `[listener:<name>]` section of smtp.ini. */
export const listenerShape = {
  /** Bind address; a comma-separated list binds each address on the same port. */
  host: 'string=0.0.0.0',
  /** TCP port. */
  port: 'int',
  /** `starttls` needs a certificate (tls.ini); `implicit` is RFC 8314 (465). */
  tls: 'enum:none|starttls|implicit=starttls',
  /**
   * `required`: submission (RFC 6409): MAIL needs AUTH or a plugin's relay grant. `none`: this listener offers no AUTH,
   * in EHLO or to an AUTH command (the MX of an install that authenticates on 587 and 465 only).
   */
  auth: 'enum:none|optional|required=optional',
  /**
   * Authenticated sessions may use as MAIL FROM, From and Sender only their own addresses and those of accounts
   * they hold a send right for (550 5.7.1). Unset: on when `auth = required` (submission).
   */
  sender_check: 'bool?',
  /** Accept a HAProxy PROXY header (v1 or v2) from the `proxy_trusted` hosts. */
  proxy: 'bool=false',
  /** Addresses and CIDRs allowed to send a PROXY header. */
  proxy_trusted: 'list=',
  /** Open connections on this listener; 0 no cap. */
  max_connections: 'int=2000',
  /** Open connections from one address, IPv6 by /64; 0 no cap. */
  max_connections_per_ip: 'int=100',
} as const

export type ListenerConfig = Infer<typeof listenerShape> & { readonly name: ListenerName }
const listenerSchema = schema(listenerShape)

/** One `[listener:<name>]` section of a service's own ini file (`imap.ini [listener:imaps]`). */
export const serviceListenerShape = {
  /** Bind address. */
  host: 'string=0.0.0.0',
  /** TCP port. */
  port: 'int',
  /** `starttls` needs a certificate (tls.ini); `implicit` is TLS from the first byte. */
  tls: 'enum:none|starttls|implicit=none',
  /** Addresses and CIDRs allowed to send a HAProxy PROXY header; empty: PROXY is off. */
  proxy_trusted: 'list=',
  /** The service's protocol on this listener, when it speaks more than one (deliver: `lmtp`). */
  protocol: 'string?',
  /** Open connections on this listener; 0 no cap. */
  max_connections: `int=${DEFAULT_MAX_CONNECTIONS}`,
  /** Open connections from one address, IPv6 by /64; 0 no cap. */
  max_connections_per_ip: `int=${DEFAULT_MAX_CONNECTIONS_PER_IP}`,
} as const
export const serviceListenerSchema = schema(serviceListenerShape)

export const tlsShape = {
  main: {
    /** PEM files, relative to the config dir. */
    key: 'string=tls_key.pem',
    /** PEM certificate chain, relative to the config dir. */
    cert: 'string=tls_cert.pem',
    /** Oldest TLS version offered. */
    min_version: 'enum:TLSv1.2|TLSv1.3=TLSv1.2',
    /** Staple the OCSP response of a certificate that names a responder (v3 `requestOCSP`). */
    ocsp_stapling: 'bool=false',
  },
} as const
/** v3's `requestOCSP` (and its older name `enableOCSPStapling`) when `ocsp_stapling` is unset. */
export const tlsSchema = preprocess(schema(tlsShape), (input) => {
  const main = { ...(input as Sections | undefined)?.main }
  const v3 = main.requestOCSP ?? main.enableOCSPStapling
  if (main.ocsp_stapling !== undefined || v3 === undefined) return input
  return { ...(input as Sections), main: { ...main, ocsp_stapling: v3True(v3) } }
})

const DEFAULT_SITE_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'"

export const httpShape = {
  main: {
    /** Unset: on, except in a v3 install (a daemon without config/services), which had no HTTP listener (`httpEnabled`). */
    enabled: 'bool?',
    /** Bind address of the HTTP listener (admin API, web apps, JMAP, DAV). */
    host: 'string=127.0.0.1',
    /** TCP port of the HTTP listener. */
    port: 'int=8080',
    /** Serve HTTPS with tls.ini's certificate. */
    tls: 'bool=false',
    /** One info line per request (method, path, status, time, Basic user, client address) under the connection id. */
    access_log: 'bool=false',
    /**
     * Longest a whole request (headers and body) may take; 0: no limit, so a multi-GB upload over a slow link is not
     * cut. `body_idle_timeout` drops a stalled upload.
     */
    request_timeout: 'duration=0ms',
    /** Longest a client may take to send the request headers; 0: no limit. */
    headers_timeout: 'duration=1m',
    /** Longest a mount waits for the next request body bytes while it reads the body; 0: no limit. */
    body_idle_timeout: 'duration=2m',
    /** Open connections; 0 no cap. */
    max_connections: 'int=2000',
    /** Open connections from one address, IPv6 by /64; browsers open several, NAT puts many users behind one. */
    max_connections_per_ip: 'int=500',
    /**
     * Reverse proxies whose `proxy_header` names the client (CIDRs). Empty: proxy headers are ignored and the socket
     * peer is the client.
     */
    trusted_proxies: 'list<cidr>=',
    /** The header the trusted proxies write: X-Forwarded-For (+ X-Forwarded-Proto), or RFC 7239 Forwarded. */
    proxy_header: 'enum:x-forwarded-for|forwarded=x-forwarded-for',
  },
  /** A static website from a directory (`static-site.ts`); every setting reloads. */
  static: {
    /**
     * The site's directory, relative to the install root (the working directory in library mode); empty: no site. A
     * symlink is resolved per request, so replacing it (rename over it) deploys a new release atomically.
     */
    root: 'string=',
    /** At `/` the site takes the bare address from the webmail's redirect; longer prefixes keep their mounts. */
    prefix: 'string=/',
    /** Host names the site answers (port ignored); empty: every host. Other hosts keep the other mounts. */
    hosts: 'list<host>=',
    /** One of `hosts`: the others redirect to it (301), e.g. `www.example.com` to `example.com`. */
    canonical_host: 'host?',
    /**
     * URL path prefixes of content-hashed files, cached a year as immutable; `!` excludes a prefix below one (Nuxt's
     * `/_nuxt/builds/` changes every build).
     */
    immutable: 'list=/_nuxt/,!/_nuxt/builds/',
    /** Cache-Control max-age of everything else. */
    max_age: 'duration=1m',
    /**
     * Content-Security-Policy; empty: none. Nuxt's inline payload script needs `'unsafe-inline'` (or its hash), and
     * WebAssembly in the page (in-browser SQLite search) `'wasm-unsafe-eval'`.
     */
    csp: `string=${DEFAULT_SITE_CSP}`,
    /** Strict-Transport-Security max-age on TLS requests; 0: none. */
    hsts: 'duration=365d',
    /** Compress text on the fly when no precompressed `.br`/`.gz` sits beside the file. */
    compress: 'bool=true',
    /** Smaller files go out uncompressed. */
    compress_min: 'bytes=1KB',
  },
  /**
   * A plain-HTTP listener on `[main] host` that answers every request with a 301 to https (`[main] port`, the site's
   * `canonical_host` applied), except ACME HTTP-01 challenges, which it serves. Read at start.
   */
  redirect: {
    /** Unset: on when `[static] root` is set and `[main] tls` is on. */
    enabled: 'bool?',
    /** The redirect target is `[main] port`. */
    port: 'int=80',
  },
  admin: {
    /**
     * Bearer token for `operator` routes (/api/v1). Empty: the daemon keeps one in `<root>/data/admin.token` (made at the
     * first start with `[main] enabled`, mode 0600), which the CLI reads. No address is trusted without it.
     */
    token: 'secret?',
  },
} as const
/** v3's `[main] docroot` (express.static at `/`) when `[static] root` is unset. */
export const httpSchema = preprocess(schema(httpShape), (input) => {
  const sections = input as Sections | undefined
  const docroot = sections?.main?.docroot
  if (docroot === undefined || sections?.static?.root !== undefined) return input
  return { ...sections, static: { ...sections?.static, root: docroot } }
})

/** `queue.ini`: the queue store (00 §3.2.7). The file queue reads a v3 queue directory in place. */
export const queueShape = {
  main: {
    /**
     * `fs`: one file per item in `dir`. `sqlite`: `haraka/queue-sqlite` in `[sqlite] dir`. `postgres`:
     * `@haraka/postgres` at `[postgres] url`, which several hosts can share.
     */
    store: 'enum:fs|sqlite|postgres=fs',
    /** The file queue's directory, relative to the install root. Daemon default `queue` (v3's place); library mode: no queue unless set. */
    dir: 'string?',
    /** Off only for benchmarks and tests: an acknowledged message may be lost on power failure. */
    fsync: 'bool=true',
  },
  sqlite: {
    /** `queue.sqlite` and the bodies, relative to the install root (the working directory in library mode). */
    dir: 'string=queue-sqlite',
  },
  postgres: {
    /** `postgres://user:pass@host:port/db`; required with `store = postgres`. */
    url: 'secret?',
    /** Postgres schema of the queue tables. */
    schema: 'string=haraka_queue',
    /** Connections per process. */
    pool: 'int=10',
    /** Several hosts lease from this queue; its `[bodies]` must then be S3 or a directory every host mounts. */
    shared: 'bool=false',
  },
  /** Where `store = postgres` keeps the message bodies. */
  bodies: {
    /** `fs`: `haraka/blob-fs` in `dir`. `s3`: `haraka/blob-s3`, any S3-compatible endpoint. */
    store: 'enum:fs|s3=fs',
    /** `bodies/` goes here, relative to the install root. */
    dir: 'string=queue-postgres',
    /** `dir` is a filesystem every host mounts (NFS, EFS), so a shared queue may keep its bodies there. */
    shared: 'bool=false',
    /** S3 endpoint URL (`store = s3`). */
    endpoint: 'string?',
    /** S3 bucket (`store = s3`). */
    bucket: 'string?',
    /** S3 region. */
    region: 'string=us-east-1',
    /** Key prefix in the bucket. */
    prefix: 'string=',
    /** S3 access key; unset: the AWS default credential chain. */
    access_key_id: 'string?',
    /** S3 secret key. */
    secret_access_key: 'secret?',
    /** `<endpoint>/<bucket>/<key>` URLs, which most S3-compatible servers other than AWS need. */
    path_style: 'bool=false',
  },
} as const
export const queueSchema = schema(queueShape)
export type QueueConfig = Infer<typeof queueShape>

export const logShape = {
  main: {
    /** Lowest level logged. */
    level: 'enum:data|protocol|debug|info|notice|warn|error|crit|alert|emerg=info',
    /** Line format: text, JSON or logfmt. */
    format: 'enum:text|json|logfmt=text',
    /** Prefix each line with its time (off when a supervisor such as systemd adds one). */
    timestamps: 'bool=false',
  },
} as const
/** v3 took format and level in any case (logger.js), and its `format=default` is `text`. */
export const logSchema = preprocess(schema(logShape), (input) => {
  const main = { ...(input as Sections | undefined)?.main }
  const lower = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : v)
  const format = lower(main.format)
  return {
    ...(input as Sections),
    main: { ...main, level: lower(main.level), format: format === 'default' ? 'text' : format },
  }
})
export type LogConfig = { readonly level: LogLevel; readonly format: LogFormat; readonly timestamps: boolean }

const DEFAULT_LISTENERS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  smtp: { port: 25, auth: 'optional' },
}

/** `host:port`, `[v6]:port` or a bare host (port 25), as v3's haraka-net-utils Endpoint parsed `listen`. */
function endpoint(text: string, port: number): { host: string; port: number } {
  if (text.startsWith('/'))
    throw new HarakaError(
      'CONFIG_INVALID',
      `smtp.ini [main] listen: ${text}: a unix socket listener is not supported; listen on 127.0.0.1 or ::1`,
    )
  if (isIPv6(text)) return { host: text === '::0' ? '::' : text, port }
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(text) ?? /^([^:]+)(?::(\d+))?$/.exec(text)
  if (m === null) throw new HarakaError('CONFIG_INVALID', `smtp.ini [main] listen: cannot parse '${text}'`)
  const host = m[1] === '::0' ? '::' : (m[1] as string)
  return { host, port: m[2] === undefined ? port : Number(m[2]) }
}

const V3_SUBMISSION_PORTS = [587, 465]

/**
 * v3's `[main] listen` (comma-separated), `port`/`listen_host`, and `smtps_port` (implicit TLS on that port), when
 * smtp.ini has no `[listener:*]` section. Named `smtp`, then `smtp-2`, … in listen order.
 */
function v3Listeners(main: Record<string, unknown>): [string, Record<string, unknown>][] | null {
  const addrs: { host: string; port: number }[] = []
  if (main.port !== undefined && main.port !== '') {
    addrs.push(endpoint(String(main.listen_host || '::'), Number(main.port)))
  }
  for (const a of String(main.listen ?? '').split(/\s*,\s*/)) if (a !== '') addrs.push(endpoint(a, 25))
  if (addrs.length === 0) return null
  const smtps = Number(main.smtps_port ?? 465)
  return addrs.map((a, i) => [
    i === 0 ? 'smtp' : `smtp-${i + 1}`,
    {
      host: a.host,
      port: a.port,
      // v3 refused MAIL on 587 and 465 until the session relayed (connection.js cmd_mail) and had no sender check
      auth: V3_SUBMISSION_PORTS.includes(a.port) ? 'required' : 'optional',
      sender_check: false,
      ...(a.port === smtps ? { tls: 'implicit' } : {}),
    },
  ])
}

/**
 * The `[listener:<name>]` sections of smtp.ini. None: v3's `listen`, else one `smtp` listener on port 25 (v3's default). The section
 * names are the listener names config/plugins scopes to (`[listener:submission]`).
 */
export async function readListeners(loader: ConfigLoader): Promise<readonly ListenerConfig[]> {
  const raw = ((await loader.raw('smtp.ini', 'ini')) ?? {}) as Record<string, unknown>
  const sections = Object.entries(raw).filter(([k]) => k.startsWith('listener:'))
  const entries = sections.length
    ? sections.map(([k, v]) => [k.slice('listener:'.length), v] as const)
    : (v3Listeners((raw.main ?? {}) as Record<string, unknown>) ?? Object.entries(DEFAULT_LISTENERS))
  const out: ListenerConfig[] = []
  for (const [name, section] of entries) {
    const result = await listenerSchema['~standard'].validate(section)
    if (result.issues) {
      const why = result.issues.map((i) => `${(i.path ?? []).join('.')}: ${i.message}`).join('; ')
      throw new HarakaError('CONFIG_INVALID', `smtp.ini [listener:${name}]: ${why}`)
    }
    out.push({ ...(result.value as Infer<typeof listenerShape>), name: name as ListenerName })
  }
  return out
}

/**
 * auth.ini `[main] plaintext_without_tls`, for every SMTP AUTH path of the MTA (native auth plugins, v3 auth plugins);
 * `haraka-suite/auth` reads the same key with the rest of the file.
 */
export async function readAuthPolicy(loader: ConfigLoader): Promise<Partial<AuthPolicy>> {
  const main = (await loader.load('auth.ini', authPolicySchema)).current().value.main
  return { plaintextWithoutTls: main.plaintext_without_tls }
}
const authPolicySchema = schema({ main: { plaintext_without_tls: 'bool=false' } } as const)

/** `config/me`, else the host name (v3). It names this server in the greeting, EHLO and trace fields, which RFC 6531 §3.7.1 keeps ASCII: a U-label becomes its A-label. */
export async function readMe(loader: ConfigLoader): Promise<string> {
  const me = (await loader.raw('me', 'value')) as string | null | undefined
  const name = typeof me === 'string' && me.trim() !== '' ? me.trim() : os.hostname()
  if (!/\P{ASCII}/u.test(name)) return name
  const ascii = domainToASCII(name)
  if (ascii === '') throw new HarakaError('CONFIG_INVALID', `config/me: not a host name: ${name}`)
  return ascii
}

/**
 * `config/services`: which service factories to compose, in order (like config/plugins). Without it a daemon runs
 * v3's pair, the SMTP listeners and outbound delivery of the queue; library mode has no queue unless given one, so
 * only `smtp`.
 */
export async function readServices(loader: ConfigLoader, daemon = true): Promise<readonly string[]> {
  const list = (await loader.raw('services', 'list')) as readonly string[] | null | undefined
  if (list?.length) return list
  return daemon ? ['smtp', 'outbound'] : ['smtp']
}

/** http.ini `[main] enabled`, else on unless this is a v3 install: a daemon without config/services. */
export async function httpEnabled(
  loader: ConfigLoader,
  enabled: boolean | null | undefined,
  daemon = true,
): Promise<boolean> {
  if (enabled !== null && enabled !== undefined) return enabled
  const list = (await loader.raw('services', 'list')) as readonly string[] | null | undefined
  return !daemon || Boolean(list?.length)
}

/** `nodes` → worker count: `0` single process, `cpus` one per CPU. */
export function workerCount(nodes: string): number {
  if (nodes === 'cpus') return os.availableParallelism()
  const n = Number(nodes)
  if (!Number.isInteger(n) || n < 0)
    throw new HarakaError('CONFIG_INVALID', `smtp.ini nodes must be 0, N or cpus, not ${nodes}`)
  return n
}

// `config check` and the config reference import the shapes of config-files.ts by module name
export { clamavConfigShape } from '#clamav'
export { footerShape } from './footer/index.ts'
export { milterSection, mtaHooksShape, policySection } from '#external'
