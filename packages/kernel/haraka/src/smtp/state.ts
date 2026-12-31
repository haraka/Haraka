// biome-ignore-all lint/suspicious/noExplicitAny: the compat views read and write v3-shaped fields by name
import type {
  Address,
  AuthIdentity,
  ChangeLog,
  ChangeLogEntry,
  CredentialProbe,
  DomainName,
  EnvelopeEditor,
  EsmtpParams,
  ListenerInfo,
  Notes,
  PluginName,
  ProxyInfo,
  Recipient,
  RecordedDecision,
  ResolvedScope,
  ResultStore,
  Session,
  SessionId,
  TenantId,
  TlsInfo,
  TraceId,
  Transaction,
  TransactionId,
} from '#core'
import { createNotes } from '#core'
import { Lru } from '#core/lru'
import type { MimeBody } from './hooks.ts'
import { is_local_ip, is_private_ip } from '@haraka/net-utils'
import * as constants from '@haraka/constants'
import HarakaNotes from '@haraka/notes'
import HarakaResults from '@haraka/results'
import { type CompatHost, compatTransaction, Connection } from '../legacy/compat.ts'
import { type BodyBudget, MessageBody, type SpoolSettings } from './body.ts'
import { type HeaderChange, Headers } from './headers.ts'

const states = constants.connection.state as Record<string, number>

/** `remote` in both shapes: v3 field names (connection.remote) and v4 `RemoteInfo`, one object. */
export class RemoteState {
  ip: string
  port: number
  host: string | null = null
  info: string | null = null
  closed = false
  is_private = false
  is_local = false
  every_hop_local = false
  constructor(ip: string, port: number) {
    this.ip = ip
    this.port = port
  }
  get isPrivate(): boolean {
    return this.is_private
  }
  get isLocal(): boolean {
    return this.is_local
  }
  get everyHopLocal(): boolean {
    return this.every_hop_local
  }
}

/**
 * is_local and is_private per address. net-utils normalises the address with ipaddr.js on every call, and clients
 * come back from the same addresses; the interface list it compares against is read once per process.
 */
const localities = new Lru<string, { readonly local: boolean; readonly private: boolean }>(10_000)

function locality(ip: string): { readonly local: boolean; readonly private: boolean } {
  let l = localities.get(ip)
  if (l === undefined) {
    const local = is_local_ip(ip)
    l = { local, private: local || is_private_ip(ip) }
    localities.set(ip, l)
  }
  return l
}

/** v3 connection.js: haraka-net-utils decides, and a local address is also private. */
/** v3's `connection.tls` for an encrypted connection (connection.js setTLS), which its tls plugin also stored as the `tls` result. */
export function tlsView(tls: TlsInfo, advertised: boolean) {
  return {
    enabled: true,
    advertised,
    verified: tls.verified,
    cipher: { name: tls.cipher, version: tls.version, standardName: tls.cipher },
    ...(tls.verifyError !== null && { verifyError: tls.verifyError }),
  }
}

export function remoteState(ip: string, port: number, everyHopLocal?: boolean): RemoteState {
  const r = new RemoteState(ip, port)
  const l = locality(ip)
  r.is_local = l.local
  r.is_private = l.private
  r.every_hop_local = everyHopLocal ?? r.is_local
  return r
}

/** One change-log entry sink per transaction (00 §3.2.4). */
export class Changes implements ChangeLog {
  readonly entries: ChangeLogEntry[] = []
  plugin: PluginName | 'core' = 'core'
  hook = 'core'
  record(op: ChangeLogEntry['op'], path: string, before: unknown, after: unknown): void {
    this.entries.push({
      seq: this.entries.length + 1,
      plugin: this.plugin,
      hook: this.hook,
      op,
      path,
      ...(before === undefined ? {} : { before }),
      ...(after === undefined ? {} : { after }),
      at: Date.now(),
    })
  }
  since(seq: number): readonly ChangeLogEntry[] {
    return this.entries.filter((e) => e.seq > seq)
  }
}

/** v4 per-recipient facts kept beside the v3 `rcpt_to` address list, which stays the one live list. */
export interface RecipientMeta {
  params: EsmtpParams
  status: Recipient['status']
  original?: Address
  scopeDomain: DomainName | null
}

/** A recipient a plugin put straight into the v3 `rcpt_to` list. */
const ADDED: RecipientMeta = { params: {}, status: 'accepted', scopeDomain: null }

/** Normalises a legacy address-rfc2821 / LegacyAddress (where `address()` is a method) to the v4 `Address` shape. */
function normalizeAddress(a: Address): Address {
  if (typeof (a as unknown as { address: unknown }).address !== 'function') return a
  const addr = (a as unknown as { address(): string }).address()
  return {
    address: addr,
    user: a.user,
    host: a.host,
    original: a.original ?? `<${addr}>`,
    isNull: () => addr === '',
    format: () => `<${addr}>`,
  }
}

/** The SMTP session (core `Session`) backed by the same state object the compat Connection reads (02 §5.3). */
export class SmtpSession implements Session {
  readonly state: Record<string, any>
  readonly connection: Connection
  readonly protocol: 'smtp' | 'lmtp'
  readonly listener: ListenerInfo
  readonly notes: Notes
  readonly decisions: RecordedDecision[] = []
  readonly startedAt = Date.now()
  readonly scope: ResolvedScope
  proxy: ProxyInfo | null
  tls: TlsInfo | null
  auth: AuthIdentity | null = null
  credentials: CredentialProbe | null = null
  tenant: TenantId | null = null
  transaction: SmtpTransaction | null = null

  constructor(
    id: SessionId,
    opts: {
      readonly protocol: 'smtp' | 'lmtp'
      readonly listener: ListenerInfo
      readonly remote: { ip: string; port: number }
      readonly local: { ip: string; port: number; host: string }
      readonly proxy: ProxyInfo | null
      readonly tls: TlsInfo | null
      readonly scope: ResolvedScope
      readonly host: CompatHost
      readonly server: Record<string, any>
    },
  ) {
    const notes = new HarakaNotes()
    notes.tls = {}
    this.state = {
      uuid: id,
      remote: remoteState(
        opts.remote.ip,
        opts.remote.port,
        opts.proxy === null ? undefined : locality(opts.proxy.proxyIp).local && locality(opts.remote.ip).local,
      ),
      local: { ip: opts.local.ip, port: opts.local.port, host: opts.local.host, info: 'Haraka' },
      hello: { host: null, verb: null },
      tls:
        opts.tls === null
          ? { enabled: false, advertised: false, verified: false, cipher: {} }
          : tlsView(opts.tls, false),
      proxy: { allowed: false, ip: opts.proxy?.proxyIp ?? null, type: opts.proxy ? 'haproxy' : null, timer: null },
      notes,
      results: null,
      relaying: false,
      phase: states.CMD,
      tranCount: 0,
      rcptCount: { accept: 0, tempfail: 0, reject: 0 },
      msgCount: { accept: 0, tempfail: 0, reject: 0 },
      capabilities: null,
      esmtp: false,
      pipelining: false,
      earlyTalker: false,
      errors: 0,
      lastResponse: null,
      currentLine: null,
      hook: null,
      startTime: Date.now(),
    }
    this.protocol = opts.protocol
    this.listener = opts.listener
    this.proxy = opts.proxy
    this.tls = opts.tls
    this.scope = opts.scope
    this.notes = createNotes('session', notes)
    this.connection = new Connection(this.state, opts.host, opts.server)
    this.state.results = new HarakaResults(this.connection)
    if (opts.tls !== null) this.state.results.add('tls', this.state.tls)
  }

  get id(): SessionId {
    return this.state.uuid
  }
  /** W3C trace-context id (32 lower-case hex) from the session uuid, derived on use rather than kept per session. */
  get traceId(): TraceId {
    return this.state.uuid.replace(/-/g, '').toLowerCase() as TraceId
  }
  get remote(): RemoteState {
    return this.state.remote
  }
  get local(): Session['local'] {
    return this.state.local
  }
  get hello(): Session['hello'] {
    const h = this.state.hello
    return h.host == null ? null : h
  }
  get relaying(): boolean {
    return this.connection.relaying
  }
  setRelaying(value: boolean): void {
    this.connection.relaying = value
  }
  get results(): ResultStore {
    return this.state.results
  }
  get transactionCount(): number {
    return this.state.tranCount
  }
  get capabilities(): readonly string[] {
    return this.state.capabilities ?? []
  }
  get errors(): number {
    return this.state.errors
  }

  /** Starts transaction n+1 (MAIL): the transaction exists before the `mail` hook runs (01 §10 C3). */
  begin(): SmtpTransaction {
    this.state.tranCount++
    const txn = new SmtpTransaction(this, `${this.id}.${this.state.tranCount}` as TransactionId)
    this.transaction = txn
    this.connection.transaction = txn.legacy
    return txn
  }

  end(): void {
    this.transaction = null
    this.connection.transaction = null
  }
}

/** The SMTP transaction (core `Transaction`) over the compat Transaction's address list and notes. */
export class SmtpTransaction implements Transaction<MimeBody> {
  readonly id: TransactionId
  readonly session: SessionId
  readonly legacy: any
  readonly notes: Notes
  readonly changes = new Changes()
  readonly decisions: RecordedDecision[] = []
  readonly tenant: TenantId | null
  readonly traceId: TraceId
  readonly scope: ResolvedScope
  readonly startedAt = Date.now()
  readonly meta = new WeakMap<object, RecipientMeta>()
  readonly #session: SmtpSession
  readonly #preData: Headers
  /** Recipients suppression.ini `action = drop` accepted: the queue step drops them. */
  readonly dropped = new WeakSet<Address>()
  mailParams: EsmtpParams = {}
  body: MessageBody | null = null
  /** Set once the engine reported the size limit passed; the bytes after it were dropped. */
  tooLarge = false

  constructor(session: SmtpSession, id: TransactionId) {
    this.#session = session
    this.id = id
    this.session = session.id
    this.tenant = session.tenant
    this.traceId = session.traceId
    this.scope = session.scope
    const onChange = (c: HeaderChange) => this.#headerChange(c)
    this.#preData = new Headers([], onChange)
    this.legacy = compatTransaction(
      id,
      () => this.headers as Headers,
      () => this.body,
    )
    this.legacy.results = new HarakaResults(session.connection)
    this.notes = createNotes('transaction', this.legacy.notes)
  }

  #headerChange(c: HeaderChange): void {
    if (c.op === 'add')
      this.changes.record('add', `/message/headers/${c.index}`, undefined, [c.field.name, c.field.raw])
    else this.changes.record('remove', `/message/headers/${c.index}`, [c.field.name, c.field.raw], undefined)
  }

  /** Starts DATA: header edits made before it are replayed on the received header block when it is parsed. */
  startBody(spool?: SpoolSettings, budget?: BodyBudget): MessageBody {
    this.body = new MessageBody((c) => this.#headerChange(c), spool, budget)
    return this.body
  }

  /** Called once the body is complete: fields added before DATA go on top of the received block, in order. */
  async finishBody(): Promise<void> {
    const body = this.body as MessageBody
    await body.end()
    const early = this.#preData.fields()
    for (let i = early.length - 1; i >= 0; i--) {
      const f = early[i] as { name: string; raw: string }
      body.headers.prepend(f.name, f.raw.replace(/^ /, ''))
    }
  }

  /**
   * A v3 plugin that set `parse_body` gets `transaction.body`, the haraka-email-message MIME tree, as v3 built it: of
   * the message after the body filters, as v3 parsed it through them.
   */
  async parseLegacyBody(): Promise<void> {
    const body = this.body as MessageBody
    if (!this.legacy.parse_body) return
    this.legacy.ensure_body(false)
    // the unfinished line's pieces: joined once its LF comes, as a BDAT body may have no LF for megabytes
    let partial: Buffer[] = []
    for await (const chunk of body.stream({ skipHeaders: true, edited: false, lineEndings: 'lf' })) {
      const text = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      let start = 0
      for (let nl = text.indexOf(0x0a); nl >= 0; nl = text.indexOf(0x0a, start)) {
        const line = text.subarray(start, nl + 1)
        this.legacy.body.parse_more(partial.length === 0 ? line : Buffer.concat([...partial, line]))
        partial = []
        start = nl + 1
      }
      if (start < text.length) partial.push(text.subarray(start))
    }
    if (partial.length > 0) this.legacy.body.parse_more(Buffer.concat(partial))
    this.legacy.body.parse_end()
  }

  get mailFrom(): Address | null {
    return this.legacy.mail_from === null ? null : normalizeAddress(this.legacy.mail_from as Address)
  }

  set mailFrom(address: Address | null) {
    this.legacy.mail_from = address
  }

  /** Single-recipient view without rebuilding the whole `rcpts` array (avoids O(N^2) during RCPT). */
  recipientOf(raw: Address): Recipient {
    const m = this.meta.get(raw) ?? ADDED
    return {
      address: normalizeAddress(raw),
      params: m.params,
      status: m.status,
      scopeDomain: m.scopeDomain,
      ...(m.original ? { original: m.original } : {}),
    }
  }

  get rcpts(): readonly Recipient[] {
    return (this.legacy.rcpt_to as Address[]).map((raw) => this.recipientOf(raw))
  }

  get headers(): Headers {
    return this.body?.headersParsed ? this.body.headers : this.#preData
  }

  get results(): ResultStore {
    return this.legacy.results
  }

  get relaying(): boolean {
    return this.#session.connection.relaying
  }

  readonly envelope: EnvelopeEditor = {
    setMailFrom: (address, params) => {
      this.changes.record('replace', '/envelope/from', this.mailFrom?.address, address.address)
      this.mailFrom = address
      if (params) this.mailParams = params
    },
    addRecipient: (address, params = {}) => {
      const list = this.legacy.rcpt_to as Address[]
      this.meta.set(address, { params, status: 'accepted', scopeDomain: null })
      list.push(address)
      this.changes.record('add', `/envelope/to/${list.length - 1}`, undefined, address.address)
    },
    replaceRecipient: (index, address) => {
      const list = this.legacy.rcpt_to as Address[]
      const old = list[index]
      if (old === undefined) throw new RangeError(`no recipient ${index}`)
      const m = this.meta.get(old)
      this.meta.set(address, { ...(m ?? ADDED), original: old })
      list[index] = address
      this.changes.record('replace', `/envelope/to/${index}`, old.address, address.address)
    },
    removeRecipient: (index) => {
      const list = this.legacy.rcpt_to as Address[]
      const [old] = list.splice(index, 1)
      if (old === undefined) throw new RangeError(`no recipient ${index}`)
      this.changes.record('remove', `/envelope/to/${index}`, old.address, undefined)
    },
  }
}
