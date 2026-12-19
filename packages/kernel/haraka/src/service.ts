import type {
  Cancellable,
  CertStore,
  HookKernel,
  LocalDomainOf,
  Logger,
  MaybePromise,
  OwnHost,
  Protocol,
  Services,
} from '#core'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { ConfigLoader } from '@haraka/config/schema'
import type { ProtocolHandler } from '#wire'
import type { HarakaHooks } from './hooks.ts'
import type { ServiceProvision } from './server.ts'

/**
 * How a protocol or feature package plugs into a server. Each package exports a
 * `ServiceFactory`; only the `haraka` package composes them, so assembly has one owner.
 */
export interface ServiceContext {
  readonly config: ConfigLoader
  /** This server's name (config/me). */
  readonly me: string
  /** The install root (`haraka -c <root>`); null in library mode. */
  readonly root: string | null
  /** tls.ini has a certificate. Without one the server runs `starttls` mounts in plaintext: do not offer STARTTLS. */
  readonly certificate?: boolean
  /**
   * The certificate source every TLS listener uses: the registered cert stores (ACME) for the host name, else tls.ini's.
   * `lookup(host)` gives what a client connecting as `host` sees, or null without any certificate.
   */
  readonly certStore?: CertStore
  /**
   * Whether a request's host is one of this server's names (`ownHosts`): absolute URLs in a response follow such a
   * request's origin, a configured public URL answers every other Host (`publicBase`), and a page names itself after
   * it (`hostTitle`).
   */
  readonly ownHost?: OwnHost
  /** The local mail domain a request's host belongs to: booking pages are per domain. */
  readonly localDomainOf?: LocalDomainOf
  readonly log: Logger
  /** Shared services by ref: the store (`storeServiceRef`), SASL and directory, the queue store, DNS, clock. */
  readonly services: Services
  readonly kernel: HookKernel<HarakaHooks>
  /** Aborted when the server shuts down. */
  readonly signal: Cancellable
}

/** Where a TCP mount listens. TLS certificates come from the server's cert store (tls.ini). */
export interface ListenSpec {
  readonly host: string
  readonly port: number
  readonly protocol: Protocol
  /** `starttls`: plaintext until the protocol upgrades; `implicit`: RFC 8314 (465, 993, 995). */
  readonly tls: 'none' | 'starttls' | 'implicit'
  /** PROXY v1/v2 from these CIDRs only. */
  readonly proxyTrusted?: readonly string[]
  readonly idleMs?: number
  /** Open connections on the listener; default `DEFAULT_MAX_CONNECTIONS`, 0 no cap. */
  readonly maxConnections?: number
  /** Open connections from one address (IPv6: its /64); default `DEFAULT_MAX_CONNECTIONS_PER_IP`, 0 no cap. */
  readonly maxConnectionsPerIp?: number
}

/** Listener caps against connection floods; `[listener:*] max_connections`, `max_connections_per_ip`. */
export const DEFAULT_MAX_CONNECTIONS = 2000
export const DEFAULT_MAX_CONNECTIONS_PER_IP = 100

/**
 * A TCP listener the service serves, named as in that service's config (`[listener:imap]`, `[listener:submission]`).
 * Without `listen` the server reads `[listener:<name>]` (host, port, tls, proxy, proxy_trusted) from `<service>.ini`.
 */
export interface TcpMount {
  readonly listener: string
  readonly listen?: ListenSpec
  // biome-ignore-start lint/suspicious/noExplicitAny: engines have unrelated input and event types; handler
  // parameters are contravariant, so `unknown` would reject every concrete handler.
  readonly handler: ProtocolHandler<any, any>
  // biome-ignore-end lint/suspicious/noExplicitAny: see above
}

/**
 * The client of an HTTP request (`clientAddress`: the peer, or what a trusted proxy reports): auto-ban, rate limits
 * and logs count by `ip`; `secure` refuses passwords over plain HTTP.
 */
export interface HttpClient {
  readonly ip: string
  /** The client's connection used TLS (to this server, or to the trusted proxy that met it). */
  readonly secure: boolean
}

/**
 * Routes on the shared HTTP(S) listener. `auth` says who may call `handle`: `none` (autoconfig, static webmail
 * assets), `user` (JMAP, webmail API: the mount authenticates the user itself, through the directory or s-auth's
 * verifier), `operator` (admin API: the server checks the http.ini admin token before calling `handle`).
 */
export interface HttpMount {
  /** Path prefix, e.g. `/jmap`, `/.well-known/jmap`, `/webmail`, `/api/v1`. Longest prefix wins. */
  readonly prefix: string
  readonly auth: 'none' | 'user' | 'operator'
  /** Match only the path equal to `prefix` (the webmail's `/`), never the paths below it. */
  readonly exact?: boolean
  /** Match only requests for these Host names (lowercase, no port); unset: every host. */
  readonly hosts?: readonly string[]
  /** Also served on the plain-HTTP redirect listener (`http.ini [redirect]`): ACME HTTP-01 (RFC 8555 §8.3). */
  readonly plain?: boolean
  /**
   * The largest request body this mount reads, in bytes; `DEFAULT_MAX_BODY` (1 MiB) when unset. The listener answers
   * 413 to a larger Content-Length and fails the body stream past it, so no mount buffers an unbounded body.
   */
  readonly maxBodyBytes?: number
  /** `client` is always set by the server; optional so mounts can be called directly in tests. */
  handle(request: Request, signal: Cancellable, client?: HttpClient): Promise<Response>
  /**
   * An HTTP upgrade (RFC 8887 JMAP over WebSocket) on this prefix: the raw node:http request and socket, which a WHATWG
   * Request cannot carry. The mount checks credentials itself; without `upgrade` the server refuses the upgrade. A throw
   * or rejection is logged and destroys the socket.
   */
  upgrade?(request: IncomingMessage, socket: Duplex, head: Buffer, client?: HttpClient): void | Promise<void>
}

export interface ServiceHealth {
  readonly name: string
  readonly ok: boolean
  readonly detail?: string
}

export interface HarakaService {
  readonly name: string
  readonly tcp?: readonly TcpMount[]
  readonly http?: readonly HttpMount[]
  /** Services this one provides to the others (e.g. the directory provides `directoryServiceRef`). */
  readonly provides?: readonly ServiceProvision[]
  /** Certificates for the server's TLS listeners (e.g. ACME), consulted before tls.ini; `watch` swaps them live. */
  readonly certStores?: readonly CertStore[]
  start?(): Promise<void>
  /** Stop new work; finish in-flight work up to the deadline. */
  drain?(deadlineMs: number): Promise<void>
  health?(): readonly ServiceHealth[]
}

export type ServiceFactory = (ctx: ServiceContext) => MaybePromise<HarakaService>
