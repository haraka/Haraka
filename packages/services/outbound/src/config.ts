import os from 'node:os'
import { HarakaError } from '@haraka/core'
import { type Infer, preprocess, schema, v3True } from '@haraka/config/schema'
import { parseDuration, parseSchedule } from './classify.ts'
import type { AddressPreference } from './mx.ts'
import type { RunnerSettings } from './runner.ts'
import { hostList, type TlsHostLists } from './tls-policy.ts'

/** `outbound.ini`. Every key has a default, so an empty file is valid. */
export const outboundConfigShape = {
  main: {
    /** Deliver queued remote mail; false on a reload stops new deliveries, attempts in flight finish. */
    enabled: 'bool=true',
    /** HELO name, DSN Reporting-MTA and MAILER-DAEMON domain; the host name when unset. */
    me: 'host?',
    /** Concurrent delivery attempts of the process. */
    max_connections: 'int=100',
    /** Concurrent attempts to one destination (domain, or MX site with shaping). */
    max_per_destination: 'int=10',
    /** Which address family of an MX host is tried first, or only. */
    address_preference: 'enum:prefer-ipv4|prefer-ipv6|ipv4|ipv6=prefer-ipv4',
    /**
     * Deliver to MX hosts on this host (tests, a local relay). Off: an MX on a loopback, link-local or interface address
     * ends the MX list, so only the hosts preferred over it are tried (RFC 5321 §5.1).
     */
    local_mx_ok: 'bool=false',
    /**
     * MX hosts looked up and addresses tried per delivery attempt (RFC 5321 §5.1: a configurable limit, at least two);
     * the recipient domain's DNS chooses how many there are. 0: no limit.
     */
    mx_address_limit: 'int=10',
    /** How long a delivery attempt holds a queue item before another worker may take it. */
    lease: 'duration=10m',
    /** How often the queue is scanned for items whose retry time came. */
    poll: 'duration=5s',
  },
  /** Concurrent attempts per destination of a traffic class, below `max_per_destination`. */
  classes: {
    /** Concurrent DSN deliveries per destination. */
    dsn: 'int=2',
    /** Concurrent report deliveries (TLS-RPT, DMARC) per destination. */
    report: 'int=2',
  },
  pool: {
    /** Messages sent over one pooled connection before it is closed. */
    max_messages: 'int=100',
    /** A pooled connection idle this long is closed with QUIT. */
    idle: 'duration=30s',
  },
  /** RFC 5321 §4.5.3.2 minimums. */
  timeouts: {
    /** TCP connect to an MX address. */
    connect: 'duration=30s',
    /** Wait for the 220 greeting. */
    greeting: 'duration=5m',
    /** Wait for the reply to a command. */
    command: 'duration=5m',
    /** Wait for the reply to the end of DATA. */
    data_end: 'duration=10m',
  },
  retry: {
    /** One delay per attempt; `*n` repeats one. Past the end the message bounces. About 5 days. */
    schedule: 'list=1m,5m,10m,20m,40m,1h*2,2h*2,4h*4,8h*12',
    /** A message still deferred this long after it was queued bounces (5.4.7). */
    max_age: 'duration=5d',
    /** A delay DSN once a message is this old; 0 = none. */
    delay_notice: 'duration=4h',
    /** Attempts that crash on one message before it is quarantined. */
    quarantine_after_crashes: 'int=5',
  },
  dsn: {
    /** RFC 3461 RET when the sender gave none. */
    ret: 'enum:FULL|HDRS=HDRS',
    /** A RET=FULL DSN carries the whole message up to this size, else its headers only. */
    max_full: 'bytes=10MB',
    /**
     * Automatic mail to an unverified envelope sender (received unauthenticated, no SPF pass, no aligned DKIM pass):
     * `drop` logs it instead of sending failure and delay DSNs, vacation responses and relayed SRS bounces.
     */
    unverified: 'enum:drop|send=drop',
  },
  tls: {
    /** `none`; `opportunistic` (STARTTLS when offered, cleartext fallback); `required` (any certificate); `verify`. */
    mode: 'enum:none|opportunistic|required|verify=opportunistic',
    /** Recipient domains whose MX hosts get `verify` (v3 tls.ini `[outbound] force_tls_hosts` when unset). */
    verify_domains: 'list?',
    /** Recipient domains whose MX hosts get no STARTTLS (v3 tls.ini `[outbound] no_tls_hosts` when unset). */
    no_tls_domains: 'list?',
    /** MX host names, addresses and CIDRs that get `verify` (v3 `force_tls_hosts` when unset). */
    verify_hosts: 'list?',
    /** MX host names, addresses and CIDRs that get no STARTTLS (v3 `no_tls_hosts` when unset). */
    no_tls_hosts: 'list?',
    /** Apply MTA-STS (RFC 8461) policies of recipient domains. */
    mta_sts: 'bool=true',
    /** DANE (RFC 7672): needs `dane_resolver`, a DNSSEC-validating resolver on a trusted path. */
    dane: 'bool=false',
    /** `host` or `host:port` of the validating resolver, e.g. a local Unbound. */
    dane_resolver: 'string?',
    /** Oldest TLS version offered. */
    min_version: 'enum:TLSv1.2|TLSv1.3=TLSv1.2',
    /** Extra CA bundle (PEM) trusted next to the system roots. */
    ca: 'path?',
    /** Client certificate (PEM files in config/), sent when an MX asks for one (v3 tls.ini `[outbound] key`, `cert`). */
    key: 'string?',
    /** Client certificate (PEM file in config/), with `key`. */
    cert: 'string?',
  },
  /** RFC 8460 reports to the domains that publish `_smtp._tls`, sent after each UTC day. */
  tls_rpt: {
    /** Collect TLS-RPT results and send the daily reports. */
    enabled: 'bool=false',
    /** organization-name; `main.me` when unset. */
    org: 'string?',
    /** contact-info; `postmaster@<me>` when unset. */
    contact: 'string?',
    /** From address of report mail; `noreply-tlsrpt@<me>` when unset. */
    from: 'string?',
  },
  /**
   * Traffic shaping by MX site, egress source pools and automated backoff, from config/shaping.yaml (or .json) over
   * the shipped baseline. Off: concurrency per destination only, as v3.
   */
  shaping: {
    /** Traffic shaping per MX site and egress source (config/shaping.yaml). */
    enabled: 'bool=false',
    /**
     * Where automated backoff state lives. `memory`: this host (the supervisor, or the process itself). `postgres`,
     * `redis`: shared by every host that names the same database (`@haraka/shaping-cluster`).
     */
    backend: 'enum:memory|postgres|redis=memory',
    /** `postgres://user:pass@host:port/db` or `redis://user:pass@host:port`; required with a shared backend. */
    url: 'secret?',
    /** Postgres: the schema of its tables. */
    schema: 'string=haraka_shaping',
    /** Redis: the prefix of its keys. */
    prefix: 'string=haraka:shaping:',
    /** How often a host reads the shared overrides: the delay before another host's backoff applies here. */
    poll: 'duration=1s',
  },
  /**
   * Shares of a busy destination when several tenants or campaigns queue for it: `<tenant>/<campaign>:<weight>` or
   * `<tenant>:<weight>` (`/<campaign>` for mail without a tenant). Unlisted: 1.
   */
  fairness: {
    /** `<tenant>/<campaign>:<weight>` or `<tenant>:<weight>`, 1 to 1000. */
    weights: 'list=',
  },
  /** Smarthost for all remote mail. */
  relay: {
    /** Smarthost; unset: deliver by MX. */
    host: 'host?',
    /** Smarthost port. */
    port: 'int=25',
    /** AUTH user at the smarthost. */
    user: 'string?',
    /** AUTH password; sent only over TLS unless `[tls] mode = none`. */
    pass: 'secret?',
    /** Speak LMTP to the smarthost. */
    lmtp: 'bool=false',
    /** TLS from the first byte (RFC 8314 submissions port 465) instead of STARTTLS. */
    implicit_tls: 'bool=false',
  },
} as const

export type OutboundConfig = Infer<typeof outboundConfigShape>

/**
 * The outbound keys of a v3 tls.ini (`tls_socket.load_plugin_tls_options`): `[outbound]`, with `force_tls_hosts`
 * inherited from `[main]`. Each list matched the MX name, its address and the recipient domain.
 */
export const v3TlsIniShape = {
  main: {
    /** v3; outbound `verify` for these hosts and domains when `[outbound] force_tls_hosts` is unset. */
    force_tls_hosts: 'list?',
  },
  outbound: {
    /** v3; read as outbound.ini `[tls] no_tls_domains` and `no_tls_hosts` when those are unset. */
    no_tls_hosts: 'list=',
    /** v3; read as outbound.ini `[tls] verify_domains` and `verify_hosts` when those are unset. */
    force_tls_hosts: 'list?',
    /** v3; read as outbound.ini `[tls] key` when that is unset. */
    key: 'string?',
    /** v3; read as outbound.ini `[tls] cert` when that is unset. */
    cert: 'string?',
  },
} as const

export type V3TlsIni = Infer<typeof v3TlsIniShape>

export const v3TlsIniSchema = schema(v3TlsIniShape)

type Sections = Record<string, Record<string, unknown> | undefined>

/** v3 `tls` (#3677); `verified` is v4's `verify`, and an unknown value fails validation as v4's would. */
function v3TlsMode(main: Record<string, unknown>): unknown {
  if (main.tls !== undefined) {
    const mode = String(main.tls).toLowerCase()
    return mode === 'verified' ? 'verify' : mode
  }
  return main.enable_tls === undefined || v3True(main.enable_tls) ? undefined : 'none'
}

/** v3 `inet_prefer`; its `default` (the resolver's order) keeps v4's. */
const V3_PREFERENCE: Record<string, string> = { v4: 'prefer-ipv4', v6: 'prefer-ipv6' }

/** v3's retry delays from `maxTempFailures`: 2^(n+5) s for n = 1 … maxTempFailures-1 (outbound/config.js). */
const v3Schedule = (failures: unknown) =>
  Array.from({ length: Number(failures) - 1 }, (_, i) => `${2 ** (i + 6)}s`).join(',')

/** `temp_fail_intervals` (v4's syntax; `none`: no retry), else `maxTempFailures`. */
function v3Retry(main: Record<string, unknown>): unknown {
  if (/^\s*none\s*$/i.test(String(main.temp_fail_intervals))) return ''
  if (main.temp_fail_intervals !== undefined) return main.temp_fail_intervals
  return main.maxTempFailures === undefined ? undefined : v3Schedule(main.maxTempFailures)
}

/**
 * v3's outbound.ini `[main]` keys under the v4 keys they map to, where the file does not set those (v3-to-v4.md).
 * v3 booleans keep v3's reading (`v3True`).
 */
function withV3(input: unknown): Sections {
  const out: Sections = { ...(input as Sections | undefined) }
  const main = out.main ?? {}
  const v3: Record<string, Record<string, unknown>> = {
    main: {
      enabled: main.disabled === undefined ? undefined : !v3True(main.disabled),
      max_connections: main.concurrency_max,
      address_preference: V3_PREFERENCE[String(main.inet_prefer)],
    },
    tls: { mode: v3TlsMode(main) },
    timeouts: { connect: main.connect_timeout },
    pool: { idle: main.pool_timeout },
    retry: { schedule: v3Retry(main) },
  }
  for (const [section, keys] of Object.entries(v3)) {
    const set = Object.entries(keys).filter(([, v]) => v !== undefined)
    if (set.length) out[section] = { ...Object.fromEntries(set), ...out[section] }
  }
  return out
}

/** `outbound.ini`, v3 keys included. */
export const outboundConfigSchema = preprocess(schema(outboundConfigShape), withV3)

export interface ServiceSettings extends RunnerSettings {
  readonly enabled: boolean
  readonly shaping: boolean
  readonly preference: AddressPreference
  readonly localMxOk: boolean
  readonly mxAddressLimit: number
  readonly pool: { readonly maxMessages: number; readonly idleMs: number }
  readonly timeouts: { connectMs: number; greetingMs: number; commandMs: number; dataEndMs: number }
  readonly caFile: string | null
  /** Client certificate files in config/. */
  readonly clientCert: { readonly key: string; readonly cert: string } | null
  readonly daneResolver: { readonly host: string; readonly port: number } | null
  readonly tlsRpt: { readonly enabled: boolean; readonly org: string; readonly contact: string; readonly from: string }
  readonly tlsHosts: TlsHostLists
}

/** `host`, `host:port`, `[v6]` or `[v6]:port`. */
export function hostPort(text: string, port: number): { readonly host: string; readonly port: number } {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(text) ?? /^([^:]+)(?::(\d+))?$/.exec(text)
  return m ? { host: m[1] as string, port: m[2] ? Number(m[2]) : port } : { host: text, port }
}

/** A weight is a share, so a bound keeps one queue from claiming the whole destination by a typo. */
const MAX_WEIGHT = 1000

function fairWeights(list: readonly string[]): ReadonlyMap<string, number> {
  const out = new Map<string, number>()
  for (const entry of list) {
    const at = entry.lastIndexOf(':')
    const weight = Number(entry.slice(at + 1))
    if (at < 1 || !Number.isInteger(weight) || weight < 1 || weight > MAX_WEIGHT)
      throw new HarakaError(
        'CONFIG_INVALID',
        `outbound.ini [fairness] weights: '${entry}' is not <tenant>[/<campaign>]:<1-${MAX_WEIGHT}>`,
      )
    out.set(entry.slice(0, at).trim(), weight)
  }
  return out
}

function clientCertFiles(key: string | null, cert: string | null): ServiceSettings['clientCert'] {
  if (key === null && cert === null) return null
  if (key === null || cert === null)
    throw new HarakaError('CONFIG_INVALID', 'outbound client certificate: set both key and cert')
  return { key, cert }
}

export function toSettings(
  c: OutboundConfig,
  hostname: string = os.hostname(),
  tlsIni: V3TlsIni | null = null,
): ServiceSettings {
  const me = c.main.me ?? hostname
  const verify = tlsIni?.outbound.force_tls_hosts ?? tlsIni?.main.force_tls_hosts ?? []
  const noTls = tlsIni?.outbound.no_tls_hosts ?? []
  const lower = (list: readonly string[]) => list.map((d) => d.toLowerCase())
  return {
    enabled: c.main.enabled,
    shaping: c.shaping.enabled,
    me,
    maxConnections: c.main.max_connections,
    maxPerDestination: c.main.max_per_destination,
    classLimits: { dsn: c.classes.dsn, report: c.classes.report },
    leaseMs: c.main.lease,
    pollMs: c.main.poll,
    retryScheduleMs: parseSchedule(c.retry.schedule, parseDuration),
    maxAgeMs: c.retry.max_age,
    delayNoticeMs: c.retry.delay_notice,
    quarantineAfterCrashes: c.retry.quarantine_after_crashes,
    dsnRet: c.dsn.ret,
    dsnMaxFullBytes: c.dsn.max_full,
    dsnUnverified: c.dsn.unverified,
    fairWeights: fairWeights(c.fairness.weights),
    tls: {
      mode: c.tls.mode,
      verifyDomains: lower(c.tls.verify_domains ?? verify),
      noTlsDomains: lower(c.tls.no_tls_domains ?? noTls),
      mtaSts: c.tls.mta_sts,
      dane: c.tls.dane && c.tls.dane_resolver !== null,
      minVersion: c.tls.min_version,
    },
    relay: c.relay.host
      ? {
          host: c.relay.host,
          port: c.relay.port,
          lmtp: c.relay.lmtp,
          implicitTls: c.relay.implicit_tls,
          ...(c.relay.user && c.relay.pass && { auth: { user: c.relay.user, pass: c.relay.pass } }),
        }
      : null,
    preference: c.main.address_preference,
    localMxOk: c.main.local_mx_ok,
    mxAddressLimit: c.main.mx_address_limit,
    pool: { maxMessages: c.pool.max_messages, idleMs: c.pool.idle },
    timeouts: {
      connectMs: c.timeouts.connect,
      greetingMs: c.timeouts.greeting,
      commandMs: c.timeouts.command,
      dataEndMs: c.timeouts.data_end,
    },
    caFile: c.tls.ca,
    clientCert: clientCertFiles(c.tls.key ?? tlsIni?.outbound.key ?? null, c.tls.cert ?? tlsIni?.outbound.cert ?? null),
    tlsHosts: { verify: hostList(c.tls.verify_hosts ?? verify), noTls: hostList(c.tls.no_tls_hosts ?? noTls) },
    daneResolver: c.tls.dane && c.tls.dane_resolver ? hostPort(c.tls.dane_resolver, 53) : null,
    tlsRpt: {
      enabled: c.tls_rpt.enabled,
      org: c.tls_rpt.org ?? me,
      contact: c.tls_rpt.contact ?? `postmaster@${me}`,
      from: c.tls_rpt.from ?? `noreply-tlsrpt@${me}`,
    },
  }
}
