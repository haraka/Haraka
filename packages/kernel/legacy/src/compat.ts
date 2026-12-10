import type { Session, Transaction as V4Transaction, Address } from '@haraka/core'
import type { QueueItem } from '@haraka/queue'

/**
 * Address shape per plugin (02 §5.4). `modern`: `@haraka/email-address` (`.address` a string). `rfc2821`:
 * `address()` a method, `host` a string. Chosen by a source scan, overridable in config/plugins (`shape=rfc2821`) or in
 * package.json (`"haraka": {"address": "rfc2821"}`).
 */
export type AddressShape = 'modern' | 'rfc2821'

export interface LegacyAddressRfc2821 extends Omit<Address, 'address'> {
  address(): string
}

/** haraka-notes: a plain object with get/set by dotted path. */
export interface LegacyNotes {
  get(path: string): unknown
  set(path: string, value: unknown): void
  readonly [key: string]: unknown
}

/** haraka-results, reused unchanged (02 §5.3). */
export interface LegacyResults {
  add(plugin: { readonly name: string } | string, obj: Record<string, unknown>): void
  incr(plugin: { readonly name: string } | string, obj: Record<string, number>): void
  push(plugin: { readonly name: string } | string, obj: Record<string, unknown>): void
  has(plugin: { readonly name: string } | string, list: string, search: string | RegExp): boolean
  get(plugin: { readonly name: string } | string): Record<string, unknown> | undefined
  collate(plugin: { readonly name: string } | string): string
}

export interface LegacyLogMethods {
  logdata(...args: unknown[]): void
  logprotocol(...args: unknown[]): void
  logdebug(...args: unknown[]): void
  loginfo(...args: unknown[]): void
  lognotice(...args: unknown[]): void
  logwarn(...args: unknown[]): void
  logerror(...args: unknown[]): void
  logcrit(...args: unknown[]): void
  logalert(...args: unknown[]): void
  logemerg(...args: unknown[]): void
}

/**
 * The compat Connection (02 §5.3): a class NAMED `Connection` (plugins.js and logger.js check constructor.name),
 * with prototype accessors over the v4 Session; no Proxy (05 §4.3). `transaction` stays a plain own property because
 * test suites `delete connection.transaction` (trial build fix). Expando properties are allowed, as in v3.
 */
export interface LegacyConnection extends LegacyLogMethods {
  readonly session: Session
  readonly uuid: string
  /** Same plain objects the v4 session uses, so mutations need no syncing. */
  remote: {
    ip: string | null
    port: number | null
    host: string | null
    info: string | null
    closed: boolean
    is_private: boolean
    is_local: boolean
  }
  local: { ip: string | null; port: number | null; host: string; info: string }
  hello: { host: string | null; verb: string | null }
  tls: { enabled: boolean; advertised: boolean; verified: boolean; cipher: object; [key: string]: unknown }
  proxy: { allowed: boolean; ip: string | null; type: string | null; timer: unknown }
  notes: LegacyNotes
  results: LegacyResults
  transaction: LegacyTransaction | null
  /** Transaction-scoped when a transaction exists (connection.js:285-296). */
  relaying: boolean
  capabilities: string[] | null
  esmtp: boolean
  pipelining: boolean
  early_talker: boolean
  errors: number
  tran_count: number
  rcpt_count: { accept: number; tempfail: number; reject: number }
  msg_count: { accept: number; tempfail: number; reject: number }
  last_response: string | null
  current_line: string | null
  hook: string | null
  start_time: number
  state: number
  /** `connection.set('remote.ip', x)` recomputes is_local / is_private (01 §10 C3). */
  set(path: string, value: unknown): void
  set(section: string, key: string, value: unknown): void
  get(path: string): unknown
  /** Routed to the v4 reply writer; keeps multi-line, DSN and the 334 empty-line behaviour. */
  respond(code: number, msg: string | readonly string[] | object, cb?: () => void): void
  pause(): void
  resume(): void
  init_transaction(cb?: () => void): void
  reset_transaction(cb?: () => void): void
  auth_results(message?: string): string | undefined
  [expando: string]: unknown
}

/** haraka-message-stream's pipe options (02 §4.5); each `pipe()` gets a fresh reader. */
export interface LegacyPipeOptions {
  line_endings?: '\n' | '\r\n'
  dot_stuffed?: boolean
  dot_stuffing?: boolean
  ending_dot?: boolean
  clamd_style?: boolean
  skip_headers?: boolean
  end?: boolean
}

export interface LegacyMessageStream {
  pipe<T extends NodeJS.WritableStream>(dest: T, options?: LegacyPipeOptions): T
  get_data(options: LegacyPipeOptions, cb: (data: Buffer) => void): void
  get_data(cb: (data: Buffer) => void): void
}

/** The compat Transaction, a class NAMED `Transaction` over the v4 transaction. `body` stays a plain own property. */
export interface LegacyTransaction extends LegacyLogMethods {
  readonly v4: V4Transaction
  readonly uuid: string
  mail_from: unknown
  /** Live array; during `rcpt` the last element is the candidate (02 §4.3). Per-shape view writes through. */
  rcpt_to: unknown[]
  notes: LegacyNotes
  results: LegacyResults
  header: {
    get(name: string): string
    get_all(name: string): string[]
    get_decoded(name: string): string
    lines(): string[]
  }
  message_stream: LegacyMessageStream
  body: unknown
  parse_body: boolean | number
  data_bytes: number
  discard_data: boolean
  msg_status: unknown
  rcpt_count: { accept: number; tempfail: number; reject: number }
  add_header(key: string, value: string): void
  add_leading_header(key: string, value: string): void
  remove_header(key: string): void
  attachment_hooks(start: (...args: unknown[]) => void): void
  set_banner(text: string, html?: string): void
  add_body_filter(ctMatch: string | RegExp, filter: (ct: string, enc: string, buf: Buffer) => Buffer | void): void
  [expando: string]: unknown
}

/** The `outbound` shim (02 §5.6): `haraka_require('outbound')` and plain-plugin `require('./outbound')`. */
export interface LegacyOutbound {
  send_email(
    from: string | object,
    to: string | object | readonly (string | object)[],
    contents: string | Buffer,
    cb?: (code: number, msg: string) => void,
    options?: Record<string, unknown>,
  ): void
  send_trans_email(txn: LegacyTransaction, cb?: (code: number, msg: string) => void): void
}

/** The HMailItem view outbound hooks get (`HMailItem` in hmail.ts): `todo` over one attempt of the v4 QueueItem. */
export interface LegacyHMailItem extends LegacyLogMethods {
  readonly item: QueueItem
  readonly todo: {
    mail_from: unknown
    rcpt_to: unknown[]
    notes: object
    uuid: string
    domain: string
    queue_time: number
    force_tls: boolean
    /** The recipients' lane and its owner's key (haraka/Haraka#3709), when they have one. */
    lane?: string
    lane_key?: string
  }
  num_failures: number
  readonly path: null
  readonly filename: string
  readonly notes: object
  bounce_error: Error | null
}

/** `server`: per process; `notes.redis` stays the haraka-plugin-redis client (02 §5.6). */
export interface LegacyServer extends LegacyLogMethods {
  notes: Record<string, unknown>
  cluster: { readonly isPrimary: boolean; readonly isMaster: boolean; readonly worker?: unknown }
  http?: { app?: unknown; express?: unknown; wss?: unknown }
}

/** `this` in a hook (01 §10 C1). */
export interface LegacyPlugin extends LegacyLogMethods {
  readonly name: string
  timeout: number
  readonly hooks: Record<string, string[]>
  readonly base: Record<string, LegacyPlugin>
  /** haraka-config module_config for the plugin dir; the real haraka-config, not a reimplementation (02 §4.9). */
  readonly config: {
    get(name: string, ...rest: unknown[]): unknown
    getDir(name: string, opts: unknown, cb: unknown): void
  }
  readonly address_shape: AddressShape
  register?(): void
  register_hook(hook: string, method: string, priority?: number): void
  inherits(parent: string): void
  haraka_require(name: string): unknown
  core_require(name: string): unknown
  shutdown?(): void
  [method: string]: unknown
}

/** Strict-legacy mode (`--strict-legacy`): the 02 §4 traps as warnings; `haraka plugins audit` reports the same list. */
export type LegacyTrap =
  | 'implicit-global'
  | 'address-method'
  | 'raw-socket'
  | 'core-internal-require'
  | 'cluster-ipc'
  | 'vm-realm'
  | 'double-next'

export interface LegacyLoadReport {
  readonly plugin: string
  readonly kind: 'plain' | 'package'
  readonly shape: AddressShape
  readonly hooks: readonly string[]
  readonly traps: readonly { readonly trap: LegacyTrap; readonly detail: string }[]
}
