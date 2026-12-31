import type {
  AccountId,
  AnyPluginDefinition,
  Cancellable,
  ExternalPluginSpec,
  ListenerInfo,
  LogLevel,
  LogSink,
  MaybePromise,
  RecordedDecision,
  ChangeLogEntry,
  ServiceRef,
  TransactionId,
  PrincipalId,
  QueueId,
  Services,
} from '#core'
import { createExtensionPoint, createServiceRef } from '#core'
import type { LibraryConfig, ReloadResult } from '@haraka/config/schema'
import type { SendAs } from '#core/submission'
import type { QueueStore } from '#queue'
import type { RunningListener } from '#wire'
import type { PackageExtension } from './extension.ts'
import type { HttpClient } from './service.ts'

export interface ServiceProvision<T = unknown> {
  readonly ref: ServiceRef<T>
  readonly impl: T
}

/**
 * Library mode (00 §3.2.11, §9.5): the server the `haraka` CLI runs, configured with plain objects of the same
 * schemas as the files. `config/plugins` becomes `config.plugins`; native plugin modules are passed as values here
 * instead of being resolved by name.
 */
export interface CreateServerOptions {
  /** Either a config directory (daemon behaviour, with watching) or one object per config file. */
  readonly config: { readonly dir: string; readonly watch?: boolean } | LibraryConfig
  /** Native plugins by value; config/plugins (or `config.plugins`) still decides order and scope. */
  readonly plugins?: readonly AnyPluginDefinition[]
  readonly external?: readonly ExternalPluginSpec[]
  /** Injected services (DNS, clock, KV, metrics): the test kit's seam, no mocks (00 §3.2.13). */
  readonly services?: readonly ServiceProvision[]
  /** Apply `HARAKA_*` env overrides in library mode. Default false. */
  readonly env?: boolean
  readonly log?: { readonly sinks: readonly LogSink[]; readonly level?: LogLevel }
  readonly queue?: QueueStore
  /** Packages that add services, hooks and plugins (haraka-suite); its own `createServer` passes it. */
  readonly extensions?: readonly PackageExtension[]
  /** Library mode always runs in-process; `nodes` is a daemon setting. */
  readonly signal?: Cancellable
}

export interface HealthReport {
  readonly live: boolean
  /** False while booting, draining, or when a required service (queue store, mail store) is down. */
  readonly ready: boolean
  readonly checks: readonly { readonly name: string; readonly ok: boolean; readonly detail?: string }[]
}

/** `haraka explain <id>` (00 §6): every decision and change for one transaction or queue item. */
export interface Explanation {
  readonly id: TransactionId | QueueId
  readonly decisions: readonly RecordedDecision[]
  readonly changes: readonly ChangeLogEntry[]
}

/** A client connection over an in-memory pipe, for the test kit: real engine, real kernel, no socket. */
export interface InjectedConnection {
  write(bytes: Uint8Array | string): void
  /** Resolves with everything the server wrote since the last read, once it is idle. */
  read(signal?: Cancellable): Promise<Uint8Array>
  end(): Promise<void>
}

export interface Server {
  /** Opens every configured listener. */
  listen(): Promise<readonly RunningListener[]>
  readonly listeners: readonly ListenerInfo[]
  /** The shared HTTP listener once `listen()` opened it; null when http.ini disables it. */
  readonly http: { readonly host: string; readonly port: number } | null
  /** The plain-HTTP redirect listener (`http.ini [redirect]`) once `listen()` opened it; null when off. */
  readonly httpRedirect: { readonly host: string; readonly port: number } | null
  /**
   * The bearer token of `operator` routes: http.ini `[admin] token`, else `<root>/data/admin.token` (created at the first
   * start with the http.ini listener on), else (library mode, or the listener off) one made for this process.
   */
  readonly adminToken: string
  /** The shared services (store, directory, queue store, ...), for embedders and the test kit. */
  readonly services: Services
  inject(listener: string, remote?: { readonly ip: string; readonly port: number }): InjectedConnection
  reload(): Promise<readonly ReloadResult<unknown>[]>
  health(): HealthReport
  explain(id: TransactionId | QueueId, signal?: Cancellable): Promise<Explanation | null>
  /** Stop accepting, let sessions finish up to `deadlineMs`, flush the queue store. */
  drain(deadlineMs: number): Promise<void>
  close(): Promise<void>
}

export type CreateServer = (options: CreateServerOptions) => Promise<Server>

export interface AdminRoute {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  /** Under `/api/v1/`. */
  readonly path: string
  /**
   * Who the route is for. The server asks for operator credentials before every admin route whatever this says: a
   * route for tenants or users belongs in its own `HttpMount` (`auth: 'user'`), which checks its caller itself.
   */
  readonly scope: 'operator' | 'tenant' | 'user'
  handle(request: Request, params: Readonly<Record<string, string>>): MaybePromise<Response>
}

/** Replaces v3 `init_http` for native plugins: routes on the admin HTTP API (00 §3.2.9). */
export const adminRoutesExtensionPoint = createExtensionPoint<{ add(route: AdminRoute): void }>('haraka.adminRoutes')

/**
 * A request through the shared HTTP listener's routing and credential checks, without a socket. The peer is not
 * loopback, so operator mounts want credentials (the MCP operator tools call the admin API this way).
 */
export type HttpDispatch = (request: Request, signal?: Cancellable) => Promise<Response>
export const httpDispatchRef = createServiceRef<HttpDispatch>('haraka.http')

/**
 * The plain-HTTP redirect listener (`http.ini [redirect]`) will own this port and serve the `plain` mounts, so a
 * service must not open its own listener there (onboard's `[acme] listen`).
 */
export const plainHttpRef = createServiceRef<{ readonly port: number }>('haraka.plainHttp')

/**
 * The Bearer token `operator` routes accept (`Server.adminToken`), for a mount that checks credentials itself
 * because it also takes lesser credentials (`/api/v1/onboard`: tenant admins read their own domains).
 */
export const adminTokenRef = createServiceRef<string>('haraka.adminToken')

/** Who sends in a submission: the account whose addresses it owns. */
export interface SubmissionActor {
  readonly account: AccountId | null
}

/**
 * The send rights of shared accounts and delegation for the submission sender check (the store's `SharingService`,
 * provided by haraka-suite). Without it a session sends only as its own addresses and aliases.
 */
export interface SendRights extends SendAs<SubmissionActor> {
  actor(principal: PrincipalId, signal?: Cancellable): Promise<SubmissionActor>
}
export const sendRightsRef = createServiceRef<SendRights>('haraka.sendRights')

/** A web sign-in the admin API accepts instead of the Bearer token: a principal with the `operator` role. */
export interface OperatorAuth {
  verifyRequest(
    request: Request,
    client: HttpClient,
  ): Promise<
    | { readonly ok: true; readonly principal: { readonly name?: string; readonly roles?: readonly string[] } }
    | { readonly ok: false; readonly response: Response }
  >
}
export const operatorAuthRef = createServiceRef<OperatorAuth>('haraka.operatorAuth')
