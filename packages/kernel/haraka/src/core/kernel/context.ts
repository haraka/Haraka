import type { ServerInfo, Session, Transaction } from '../context.ts'
import type { PluginName } from '../ids.ts'
import type { LogContext, Logger } from '../log.ts'
import { bindResults } from '../runtime/results.ts'
import type { PluginBinding, ResolvedScope, ScopeKind } from '../scope.ts'
import { type DnsResolver, dnsServiceRef, type Services } from '../services.ts'
import type { PluginResults, ResultStore } from '../state.ts'
import { SERVER_SCOPE } from './scope.ts'

/** What the kernel needs from a hook's target, built once per phase. */
export interface ContextView {
  readonly scope: ResolvedScope
  readonly session: Session | null
  readonly txn: Transaction | null
  readonly server: ServerInfo | null
  /** Session results, or the transaction's while one exists. Null for server hooks. */
  readonly results: ResultStore | null
  /** The ids lines from this phase carry. */
  readonly logContext: LogContext
  /** What `abort()` is called with on disconnect: the session, or the server info. */
  readonly key: object
  /** The facts `when` reads. */
  readonly relaying: boolean
  /** The delivery attempt outbound hooks run for (`DeliveryCtx.delivery`); absent elsewhere. */
  readonly delivery?: unknown
  /** The store event store observe hooks run for (`AccountCtx.event`); absent elsewhere. */
  readonly event?: unknown
}

/** How the kernel turns a hook's target into a context view; one per context kind. */
export interface ContextSpec<T> {
  view(target: T): ContextView
  /** The scope kinds beyond server and listener its views resolve; a binding to another kind never reaches the hook. */
  readonly scopes?: readonly ScopeKind[]
}

class ServerView implements ContextView {
  readonly scope = SERVER_SCOPE
  readonly session = null
  readonly txn = null
  readonly results = null
  readonly relaying = false
  readonly server: ServerInfo
  readonly key: object
  readonly logContext: LogContext
  constructor(server: ServerInfo) {
    this.server = server
    this.key = server
    this.logContext = { scope: `worker:${server.worker}` }
  }
}

class SessionView implements ContextView {
  readonly txn = null
  readonly server = null
  readonly session: Session
  readonly key: object
  constructor(session: Session) {
    this.session = session
    this.key = session
  }
  get scope() {
    return this.session.scope
  }
  get results() {
    return this.session.results
  }
  get logContext(): LogContext {
    return { conn_id: this.session.id, trace_id: this.session.traceId }
  }
  get relaying() {
    return this.session.relaying
  }
}

class TransactionView implements ContextView {
  readonly server = null
  readonly txn: Transaction
  readonly session: Session
  readonly key: object
  constructor(txn: Transaction, session: Session) {
    this.txn = txn
    this.session = session
    this.key = session
  }
  get scope() {
    return this.txn.scope
  }
  get results() {
    return this.txn.results
  }
  get logContext(): LogContext {
    return { conn_id: this.txn.session, txn_id: this.txn.id, trace_id: this.txn.traceId }
  }
  get relaying() {
    return this.txn.relaying
  }
}

export const serverContext: ContextSpec<ServerInfo> = { view: (server) => new ServerView(server) }
export const sessionContext: ContextSpec<Session> = { view: (session) => new SessionView(session) }

/** A transaction carries only its session's id, so the protocol supplies the lookup. */
export const transactionContext = (sessionOf: (txn: Transaction) => Session): ContextSpec<Transaction> => ({
  view: (txn) => new TransactionView(txn, sessionOf(txn)),
})

/** What a handler context reads from the entry it runs for. */
export interface ContextEntry {
  readonly name: PluginName
  readonly info: { readonly name: PluginName; readonly binding: PluginBinding }
  /** The binding; its `config` is the current snapshot. */
  readonly plugin: { readonly config: unknown }
}

/** What a handler context reads from the phase it runs in. */
export interface ContextPhase {
  readonly view: ContextView
  readonly services: Services
  readonly log: Logger
  signalFor(ctx: HookContext): AbortSignal
}

/**
 * `ctx` for one handler call. Fields a handler rarely reads (`log`, `signal`, `results`, `dns`) are built on first
 * access, so a sync handler that reads only `config` costs one small allocation.
 */
export class HookContext {
  readonly config: unknown
  readonly #phase: ContextPhase
  readonly #entry: ContextEntry
  /** `log`, `results`, `dns` and the signal's controller, built on first access. */
  #lazy: Lazy | undefined

  constructor(phase: ContextPhase, entry: ContextEntry) {
    this.#phase = phase
    this.#entry = entry
    this.config = entry.plugin.config
  }

  get #extra(): Lazy {
    this.#lazy ??= {}
    return this.#lazy
  }

  /** Set by the phase when `signal` is first read. */
  get controller(): AbortController | undefined {
    return this.#lazy?.controller
  }

  set controller(value: AbortController | undefined) {
    this.#extra.controller = value
  }

  get log(): Logger {
    const lazy = this.#extra
    lazy.log ??= this.#phase.log.child({ ...this.#phase.view.logContext, origin: this.#entry.name })
    return lazy.log
  }

  get signal(): AbortSignal {
    return this.#phase.signalFor(this)
  }

  get services(): Services {
    return this.#phase.services
  }

  get plugin() {
    return this.#entry.info
  }

  get server() {
    return this.#phase.view.server
  }

  get session() {
    return this.#phase.view.session
  }

  get remote() {
    return this.#phase.view.session?.remote
  }

  get txn() {
    return this.#phase.view.txn
  }

  get headers() {
    return this.#phase.view.txn?.headers
  }

  get delivery() {
    return this.#phase.view.delivery
  }

  get event() {
    return this.#phase.view.event
  }

  get results(): PluginResults | undefined {
    const store = this.#phase.view.results
    if (store === null) return undefined
    const lazy = this.#extra
    lazy.results ??= bindResults(store, this.#entry.name)
    return lazy.results
  }

  get dns(): DnsResolver {
    const lazy = this.#extra
    if (lazy.dns === undefined) {
      const base = this.#phase.services.get(dnsServiceRef)
      lazy.dns = { resolve: (name, type, signal) => base.resolve(name, type, signal ?? this.signal) }
    }
    return lazy.dns
  }
}

interface Lazy {
  controller?: AbortController | undefined
  log?: Logger
  results?: PluginResults
  dns?: DnsResolver
}
