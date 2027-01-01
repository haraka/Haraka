import type {
  AccountId,
  AuthIdentity,
  CommandId,
  Decision,
  Grantee,
  HookKernel,
  Logger,
  MailboxId,
  Modseq,
  Rights,
  Uid,
} from 'haraka/core'
import { changeRights, hasAnyRight, imapRights, SUPPORTED_RIGHTS } from 'haraka/core'
import { publishDiagnostic } from 'haraka/core'
import type { DirectoryBackend, SaslContext, SaslExchange, SaslService } from '#auth'
import type { BanService } from 'haraka/ban'
import {
  type AccountStore,
  type AclEntry,
  type AppendInput,
  type BlobWriter,
  type BlobWriteResult,
  type ChangeOrigin,
  type Flag,
  type MailboxInfo,
  type MailView,
  mayFlag,
  type MessageMeta,
  type SharingService,
  type StoreService,
  StoreError,
  uidsOf,
} from '#store'
import { HEADER_SCAN, hasEightBitHeader } from '#store/surrogate'
import type { DriverConnection } from 'haraka/wire'
import type {
  AppendMessage,
  CatenatePart,
  Command,
  CommandName,
  FetchItem,
  ListReturnOption,
  MailboxName,
  NotifySpec,
  SearchKey,
  SearchReturnOption,
  SearchSource,
  Section,
  SequenceSet,
  StatusItem,
} from '../ast.ts'
import { defaultFramerLimits, type FramerLimits } from '../framer.ts'
import { REV2_BASE } from '../parser/index.ts'
import { defaultParserLimits, type ParserLimits } from '../parser/reader.ts'
import type { EsearchData, FetchResponseItem, ListResponseData, Response, ResponseCode } from '../responses.ts'
import type {
  ImapCapability,
  ImapEngineEvent,
  ImapEngineInput,
  ImapHooks,
  ImapSessionState,
  ImapState,
} from '../session.ts'
import { DEFAULT_NAMESPACES, namespaceResponse, type SharedNamespaces } from '../namespace.ts'
import type { ImapSieveCause, ImapSieveOutcome, ImapSieveRunner } from '../imapsieve.ts'
import { normalName, type Place, SessionAccounts } from './accounts.ts'
import { storeFailure } from './errors.ts'
import {
  distinctItems,
  fetchFields,
  fetchMetaResponse,
  MAX_BODY_ITEMS,
  fetchResponse,
  planFetch,
  resolveSection,
  setsSeen,
  UnknownCte,
} from './fetch.ts'
import { canonicalPattern, DELIMITER, type ListEntry, listEntries, patternMatcher } from './list.ts'
import { InvalidSet, resolveSet } from './resolve.ts'
import { compileSearch, SEARCH_CHARSETS, SearchRefused, UnsupportedKey, usesModseq } from './search.ts'
import { fetchUrlauth, generateUrlauth, parseUrlauth, resetUrlauthKeys } from '../urlauth.ts'
import { formatSet, sortedUidSet, View } from './view.ts'

/** The largest literal a client may send before it authenticates (a long password, a SASL token). */
export const PRE_AUTH_LITERAL_MAX = 8192

/** Resolved `imap.ini` values a session needs (08 §7). */
export interface ImapSettings {
  readonly hostname: string
  readonly greeting: string
  readonly rev2: boolean
  readonly loginRequiresTls: boolean
  /** STARTTLS can be offered (a certificate exists and the listener is not implicit TLS). */
  readonly starttls: boolean
  readonly appendLimit: number
  readonly literalPlus: boolean
  /** Failed logins before BYE. */
  readonly maxAuthFailures: number
  readonly sessionsPerAccount: number
  readonly sessionsPerIp: number
  readonly compress: boolean
  readonly condstore: boolean
  readonly qresync: boolean
  readonly sort: boolean
  readonly thread: boolean
  readonly acl: boolean
  readonly metadata: boolean
  readonly uidonly: boolean
  readonly multisearch: boolean
  readonly notify: boolean
  readonly urlauth: boolean
  readonly disabled: readonly string[]
  /** RFC 9698 JMAPACCESS: the JMAP session URL, when JMAP is served. */
  readonly jmapUrl: string | null
  /** RFC 6785 §3.1 IMAPSIEVE: ManageSieve URL (`sieve://host[:port]`), or null for `sieve://<hostname>`. */
  readonly sieveUrl: string | null
  /** Pages of messages a FETCH or SEARCH result is sent in (08 §7 "one page" per turn). */
  readonly pageSize: number
  /** A FETCH yields to other sessions after this many ms of work, or after a page. */
  readonly stepBudgetMs: number
  /** The framer limits from `imap.ini [limits]`; `maxLiteral` is `appendLimit`. */
  readonly framer: Omit<FramerLimits, 'maxLiteral' | 'maxCommandBytes'>
  readonly parser: ParserLimits
  /** A session not authenticated within this is closed (RFC 9051 §5.4 leaves it to the server). */
  readonly preAuthMs: number
  /** An IDLE command running this long ends with BYE. */
  readonly idleMs: number
  /** RFC 2342 prefixes of other users' and shared accounts (`imap.ini [namespace]`). */
  readonly namespaces: SharedNamespaces
}

export const defaultSettings: ImapSettings = {
  hostname: 'localhost',
  greeting: 'Haraka IMAP ready',
  rev2: true,
  loginRequiresTls: true,
  starttls: false,
  appendLimit: 50 * 1024 * 1024,
  literalPlus: true,
  maxAuthFailures: 3,
  sessionsPerAccount: 50,
  sessionsPerIp: 20,
  compress: true,
  condstore: true,
  qresync: true,
  sort: true,
  thread: true,
  acl: true,
  metadata: true,
  uidonly: false,
  multisearch: true,
  notify: true,
  urlauth: false,
  disabled: [],
  jmapUrl: null,
  sieveUrl: null,
  pageSize: 500,
  stepBudgetMs: 5,
  framer: defaultFramerLimits,
  parser: defaultParserLimits,
  preAuthMs: 60_000,
  idleMs: 30 * 60_000,
  namespaces: DEFAULT_NAMESPACES,
}

/**
 * When a long command yields to other sessions: after `page` responses or `budgetMs` of work, whichever comes first,
 * so no session holds the event loop.
 */
export function turnBudget(page: number, budgetMs: number, now: () => number = () => performance.now()) {
  let started = now()
  return {
    due: (pending: number): boolean => pending >= page || now() - started >= budgetMs,
    reset(): void {
      started = now()
    },
  }
}

/** Process-wide state shared by the sessions of one listener set. */
export class ImapShared {
  readonly perAccount = new Map<AccountId, number>()
  readonly perIp = new Map<string, number>()

  static count(map: Map<string, number>, key: string, delta: number): number {
    const n = (map.get(key) ?? 0) + delta
    if (n > 0) map.set(key, n)
    else map.delete(key)
    return n
  }
}

export interface SessionDeps {
  readonly store: StoreService
  /** Every account, the own one too, opens through it (docs/reference/sharing.md). */
  readonly sharing: SharingService
  readonly sasl: SaslService
  readonly settings: ImapSettings
  readonly shared: ImapShared
  /** Quota limits come from the directory (07 §4.3); without one, QUOTA reports usage only. */
  readonly directory?: DirectoryBackend
  /** Auto-ban (07 §4.3): a banned IP gets BYE at connect; failures are recorded by the SASL service. */
  readonly ban?: BanService
  /** The IMAP hooks (08 §3); without a kernel the session runs with no plugins. */
  readonly kernel?: HookKernel<ImapHooks>
  readonly now?: () => number
  /** Credential changes in this process: the session re-checks its login (`SaslService.holds`) at once. */
  readonly credentialEvents?: { subscribe(listener: (principal: string) => void): () => void }
  /** How often a logged-in session re-checks its login, for changes in other processes; default 60 s. */
  readonly recheckMs?: number
  /** RFC 6785 IMAP Sieve runner (direct or lazy lookup). */
  readonly imapSieve?: ImapSieveRunner | (() => ImapSieveRunner | undefined)
}

type Conn = DriverConnection<ImapEngineInput>
/** One command shape; an intersection, since some AST nodes share a variant among several names. */
type Cmd<N extends CommandName> = Command & { readonly name: N }
type Tagged = Extract<Response, { type: 'tagged' }>
/** Untagged responses, then the tagged one; `null` when the handler answered by itself (IDLE, AUTHENTICATE). */
type Reply = { readonly responses: Response[]; readonly after?: ImapEngineInput } | null

const SYSTEM_FLAGS = ['\\Answered', '\\Flagged', '\\Deleted', '\\Seen', '\\Draft']
const SPECIAL_USE = new Set([
  '\\All',
  '\\Archive',
  '\\Drafts',
  '\\Flagged',
  '\\Junk',
  '\\Sent',
  '\\Trash',
  '\\Important',
  '\\Snoozed',
])
/** RFC 4314 §3.7 / DESIGN §5.1: no right is tied to another. */
const LISTRIGHTS_OPTIONAL = ['l', 'r', 's', 'w', 'i', 'p', 'k', 'x', 't', 'e', 'a', 'c', 'd']
const PASSWORD_MECHANISMS = new Set(['PLAIN', 'LOGIN'])
/** RFC 4648 base64, padded: the AUTHENTICATE continuation is held to what SASL-IR is (`parser/commands.ts`). */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const NO_EXPUNGE = new Set<CommandName>(['FETCH', 'STORE', 'SEARCH', 'SORT', 'THREAD'])

/** A resolved mailbox: its account's view, the mailbox as that account names it, and its wire name. */
interface Found {
  readonly view: MailView
  readonly prefix: string
  readonly mb: MailboxInfo
  readonly name: string
}

/** A LIST name with the mailbox it reports, if any; placeholders are namespace prefixes and owner roots. */
type ListedEntry = ListEntry & { readonly placeholder: boolean; readonly found: Found | null }

const placeholder = (name: string, childSubscribed: boolean): ListedEntry => ({
  name,
  mailbox: null,
  hasChildren: true,
  subscribed: false,
  childSubscribed,
  placeholder: true,
  found: null,
})

/** The selected mailbox's account, its wire prefix, and the rights held when it was selected (PERMANENTFLAGS). */
interface Selection {
  readonly store: MailView
  readonly prefix: string
  readonly rights: Rights
}

/** One text for unknown and missing mailboxes (DESIGN §6 invariant 2), as `storeFailure` writes it. */
const NO_MAILBOX = 'Mailbox does not exist'

const hidden = (err: unknown): boolean => err instanceof StoreError && err.code === 'STORE_NO_MAILBOX'

/** Commands on the selected mailbox (RFC 9051 §6.4 and extensions). */
const SELECTED_STATE = new Set<CommandName>([
  'CLOSE',
  'UNSELECT',
  'EXPUNGE',
  'SEARCH',
  'FETCH',
  'STORE',
  'COPY',
  'MOVE',
  'SORT',
  'THREAD',
  'REPLACE',
  'UIDBATCHES',
])

const refusal = (err: unknown): boolean =>
  err instanceof StoreError && (err.code === 'STORE_NO_PERMISSION' || err.code === 'STORE_NO_MAILBOX')

/** A refused store call that the command answers OK without its effect. */
const unlessRefused = (err: unknown): undefined => {
  if (!refusal(err)) throw err
  return undefined
}

/** Where a missing mailbox and a missing right are one refusal (CREATE). */
const asNoPerm = (err: unknown): never => {
  if (refusal(err)) no('Permission denied', 'NOPERM')
  throw err
}

const tagged = (tag: string, status: Tagged['status'], text: string, code?: ResponseCode): Tagged =>
  code ? { type: 'tagged', tag, status, code, text } : { type: 'tagged', tag, status, text }

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64')

class Failure extends Error {
  readonly status: 'NO' | 'BAD'
  readonly code: ResponseCode | undefined
  constructor(status: 'NO' | 'BAD', text: string, code?: ResponseCode) {
    super(text)
    this.status = status
    this.code = code
  }
}

const no = (text: string, code?: ResponseCode['code']): never => {
  throw new Failure('NO', text, code ? ({ code } as ResponseCode) : undefined)
}
const bad = (text: string, code?: ResponseCode['code']): never => {
  throw new Failure('BAD', text, code ? ({ code } as ResponseCode) : undefined)
}

/** draft-ietf-extra-email-snooze §3: only the server puts mail into a `\Snoozed` mailbox. */
const refuseSnoozed = (mb: { readonly specialUse: readonly string[] }) => {
  if (mb.specialUse.includes('\\Snoozed')) no('Mail cannot be put into the Snoozed mailbox', 'CANNOT')
}

interface Streaming {
  readonly writer: BlobWriter
  readonly binary: boolean
  nul: boolean
  failed: unknown
}

/**
 * One IMAP connection's session (08 §4.4): the RFC 9051 state machine, the selected-mailbox view and every command
 * handler. Commands run strictly one at a time; a handler awaits its store call, then answers, so nothing is sent
 * before the change is committed.
 */
export class ImapSession {
  readonly #conn: Conn
  readonly #deps: SessionDeps
  readonly #s: ImapSettings
  #log: Logger
  #state: ImapState = 'not-authenticated'
  #tls = false
  #tlsInfo: SaslContext['tls'] = null
  #compressed = false
  #account: AccountId | null = null
  #principal: AuthIdentity['principal'] | null = null
  #identity: AuthIdentity | null = null
  #accounts: SessionAccounts | null = null
  #view: View | null = null
  #sel: Selection | null = null
  #unwatch: (() => void) | null = null
  #dirty = false
  #enabled = new Set<string>()
  #saved: Uid[] | null = null
  #sasl: { tag: string; exchange: SaslExchange } | null = null
  #idle: { tag: string; started: number } | null = null
  #idleWork: Promise<void> = Promise.resolve()
  #streaming: Streaming | null = null
  #streamed: Promise<BlobWriteResult | { nul: true } | { error: unknown }>[] = []
  #counted = false
  #ipCounted = false
  #closed = false
  #authFailures = 0
  #cmdId: CommandId | null = null
  /** RFC 5267 CONTEXT=SEARCH: searches whose results this session keeps current, by tag. */
  #updates = new Map<string, { readonly uid: boolean; readonly keys: SearchKey; results: Set<Uid> }>()
  #contextDirty = false
  /** RFC 5465 NOTIFY: the client's event groups and the account change-log position notifications are read from. */
  #notify: NotifyState | null = null
  #notifyDirty = false
  #busy = false
  /** The login no longer holds: BYE once the running command has answered. */
  #expired = false
  #releaseLogin: (() => void) | null = null
  #notifyWork: Promise<void> = Promise.resolve()

  constructor(conn: Conn, deps: SessionDeps) {
    this.#conn = conn
    this.#deps = deps
    this.#s = deps.settings
    this.#log = conn.log
    this.#tls = conn.info.tls !== null
  }

  /** What the IMAP hooks see; `conn_id`/`cmd_id`/`account` give their log lines the session's ids. */
  #target(): ImapSessionState & Record<string, unknown> {
    const conn = this.#conn
    return {
      id: conn.id,
      conn_id: conn.id,
      ...(this.#cmdId ? { cmd_id: this.#cmdId } : {}),
      ...(this.#account ? { account: this.#account } : {}),
      listener: {
        name: 'imap',
        protocol: 'imap',
        host: conn.info.local.ip,
        port: conn.info.local.port,
        implicitTls: false,
      },
      remote: conn.info.remote,
      tls: this.#tlsInfo ?? conn.info.tls,
      state: this.#state,
      auth: this.#identity,
      account: this.#account,
      enabled: this.#enabled,
      selected: this.#view,
      clientId: null,
      compressed: this.#compressed,
      traceId: conn.id,
      scope: null,
    } as unknown as ImapSessionState & Record<string, unknown>
  }

  get state(): ImapState {
    return this.#state
  }

  #send(responses: readonly Response[]): void {
    this.#conn.submit({ type: 'responses', responses: this.#view ? this.#announceKeywords(responses) : responses })
  }

  /** A keyword a client sees in FETCH FLAGS must be in FLAGS first (RFC 9051 §7.3.5): send FLAGS again when one is new. */
  #announceKeywords(responses: readonly Response[]): readonly Response[] {
    const view = this.#view as View
    let out: Response[] | null = null
    for (const [i, r] of responses.entries()) {
      if (r.type === 'FETCH') {
        let added = false
        for (const item of r.items)
          if (item.item === 'FLAGS')
            for (const f of item.flags)
              if (!f.startsWith('\\') && !view.keywords.has(f.toLowerCase())) {
                view.keywords.set(f.toLowerCase(), f)
                added = true
              }
        if (added) {
          out ??= responses.slice(0, i)
          out.push(...this.#flagsResponses(view))
        }
      }
      out?.push(r)
    }
    return out ?? responses
  }

  /** PERMANENTFLAGS lists the flags the actor's rights let it set (RFC 4314 §4: `s` \Seen, `t` \Deleted, `w` the rest). */
  #flagsResponses(view: View): Response[] {
    const flags = [...SYSTEM_FLAGS, ...view.keywords.values()]
    const rights = view.readOnly ? '' : (this.#sel?.rights ?? '')
    const permitted = flags.filter((f) => mayFlag(rights, f as Flag))
    if (rights.includes('w')) permitted.push('\\*')
    return [
      { type: 'FLAGS', flags },
      {
        type: 'status',
        status: 'OK',
        code: { code: 'PERMANENTFLAGS', flags: permitted },
        text: permitted.length ? 'Flags permitted' : 'No permanent flags permitted',
      },
    ]
  }

  #origin(): ChangeOrigin {
    return { protocol: 'imap', session: this.#conn.id }
  }

  #saslContext(): SaslContext {
    return {
      protocol: 'imap',
      remoteIp: this.#conn.info.remote.ip,
      tls: this.#conn.info.tls ?? this.#tlsInfo,
      service: 'imap',
      host: this.#s.hostname,
      sessionId: this.#conn.id,
    }
  }

  get #loginDisabled(): boolean {
    return this.#s.loginRequiresTls && !this.#tls
  }

  /** LOGINDISABLED covers the SASL password mechanisms too: the same password crosses in the clear. */
  #mechanisms(): readonly string[] {
    const all = this.#deps.sasl.mechanisms(this.#saslContext())
    return this.#loginDisabled ? all.filter((m) => !PASSWORD_MECHANISMS.has(m.toUpperCase())) : all
  }

  open(): Promise<void> | void {
    const ip = this.#conn.info.remote.ip
    if (ImapShared.count(this.#deps.shared.perIp, ip, 1) > this.#s.sessionsPerIp) {
      ImapShared.count(this.#deps.shared.perIp, ip, -1)
      this.#log.notice(`too many connections from ${ip}`)
      publishDiagnostic('haraka:listener:refused', { protocol: 'imap', reason: 'max_connections_per_ip' })
      this.#send([{ type: 'status', status: 'BYE', code: { code: 'UNAVAILABLE' }, text: 'Too many connections' }])
      this.#conn.submit({ type: 'logout' })
      this.#closed = true
      return
    }
    this.#ipCounted = true
    if (this.#deps.ban || this.#deps.kernel) return this.#admit()
    this.#greet()
  }

  async #admit(): Promise<void> {
    const verdict = await this.#deps.ban?.isBanned(this.#conn.info.remote.ip, this.#conn.signal)
    if (verdict?.banned) {
      this.#log.notice(`refused banned ${this.#conn.info.remote.ip}${verdict.reason ? `: ${verdict.reason}` : ''}`)
      publishDiagnostic('haraka:listener:refused', { protocol: 'imap', reason: 'banned' })
      this.#send([
        { type: 'status', status: 'BYE', code: { code: 'UNAVAILABLE' }, text: 'Too many failures; try again later' },
      ])
      this.#conn.submit({ type: 'logout' })
      this.#closed = true
      return
    }
    const kernel = this.#deps.kernel
    if (kernel) return this.#connectHook(kernel)
    this.#greet()
  }

  async #connectHook(kernel: HookKernel<ImapHooks>): Promise<void> {
    const out = await kernel.decide('imap_connect', this.#target())
    const d = out.decision
    if (d && d.action !== 'accept') {
      this.#send([{ type: 'status', status: 'BYE', text: decisionText(d, 'Service not available') }])
      this.#conn.submit({ type: 'logout' })
      this.#closed = true
      return
    }
    this.#greet(d?.text === undefined ? undefined : decisionText(d, ''))
  }

  #greet(text = this.#s.greeting): void {
    this.#send([
      {
        type: 'status',
        status: 'OK',
        code: { code: 'CAPABILITY', capabilities: this.capabilities() },
        text,
      },
    ])
  }

  /** CAPABILITY for the current state; before login only what a client needs to log in (RFC 9051 §6.1.1). */
  capabilities(): string[] {
    const caps = ['IMAP4rev1']
    if (this.#s.rev2) caps.push('IMAP4rev2')
    if (this.#state === 'not-authenticated') {
      caps.push('SASL-IR', 'ID', 'ENABLE', 'IDLE', this.#s.literalPlus ? 'LITERAL+' : 'LITERAL-')
      if (this.#s.starttls && !this.#tls) caps.push('STARTTLS')
      for (const m of this.#mechanisms()) caps.push(`AUTH=${m}`)
      if (this.#loginDisabled) caps.push('LOGINDISABLED')
      return caps
    }
    const s = this.#s
    caps.push(...REV2_BASE.filter((c) => c !== 'IMAP4rev1' && c !== 'IMAP4rev2' && c !== 'LITERAL-'))
    caps.push(s.literalPlus ? 'LITERAL+' : 'LITERAL-', 'ID', 'CHILDREN', 'CREATE-SPECIAL-USE', 'UTF8=ACCEPT')
    caps.push(`APPENDLIMIT=${s.appendLimit}`)
    if (s.condstore) caps.push('CONDSTORE')
    if (s.qresync) caps.push('QRESYNC')
    if (s.compress && !this.#compressed) caps.push('COMPRESS=DEFLATE')
    caps.push('QUOTA', 'QUOTA=RES-STORAGE', 'QUOTA=RES-MESSAGE')
    caps.push('CONTEXT=SEARCH')
    if (s.sort) caps.push('SORT', 'SORT=DISPLAY', 'ESORT', 'CONTEXT=SORT')
    if (s.thread) caps.push('THREAD=ORDEREDSUBJECT', 'THREAD=REFERENCES')
    caps.push('PARTIAL', 'PREVIEW')
    if (s.acl) caps.push('ACL', 'RIGHTS=texk')
    if (s.metadata) {
      caps.push('METADATA', 'METADATA-SERVER', 'LIST-METADATA')
      if (!s.disabled.includes('IMAPSIEVE') && this.#imapSieveRunner())
        caps.push(`IMAPSIEVE=${s.sieveUrl ?? `sieve://${s.hostname}`}`)
    }
    caps.push('OBJECTID', 'MULTIAPPEND', 'WITHIN', 'SAVEDATE', 'REPLACE', 'CATENATE', 'UIDBATCHES')
    if (s.uidonly) caps.push('UIDONLY')
    if (s.multisearch) caps.push('MULTISEARCH')
    if (s.notify) caps.push('NOTIFY')
    if (s.urlauth) caps.push('URLAUTH')
    if (s.jmapUrl) caps.push('JMAPACCESS')
    return caps.filter((c) => !s.disabled.includes(c))
  }

  async onEvent(event: ImapEngineEvent): Promise<void> {
    if (this.#closed && event.type !== 'closed') return
    switch (event.type) {
      case 'command':
        if (this.#idle) return this.#idleGarbage()
        return this.#command(event.command, event.id)
      case 'parse-error':
        if (this.#idle) return this.#idleGarbage()
        this.#streamed = []
        this.#send([
          event.error.tag !== null && /^Mailbox name is not valid/.test(event.error.reason)
            ? tagged(event.error.tag, 'NO', event.error.reason, { code: 'CANNOT' })
            : event.error.tag === null
              ? { type: 'status', status: 'BAD', text: event.error.reason }
              : tagged(event.error.tag, 'BAD', `Error in IMAP command: ${event.error.reason}`, event.error.code),
        ])
        return
      case 'literal-announced':
        return this.#literal(event)
      case 'literal-chunk':
        return this.#chunk(event.bytes, event.final)
      case 'idle-done':
        return this.#idleDone()
      case 'auth-line':
        return this.#authLine(event.response)
      case 'limit': {
        this.#streamed = []
        const text = `Command refused: ${event.error}`
        const code: ResponseCode | undefined =
          event.error === 'literal-too-large'
            ? { code: 'TOOBIG' }
            : event.error === 'line-too-long'
              ? undefined
              : { code: 'LIMIT' }
        this.#send([
          event.tag === null
            ? { type: 'status', status: 'BAD', text }
            : tagged(event.tag, event.error === 'literal-too-large' ? 'NO' : 'BAD', text, code),
        ])
        return
      }
      case 'tls':
        this.#tls = true
        this.#tlsInfo = event.tls
        return
      case 'closed':
        return this.close()
    }
  }

  async close(): Promise<void> {
    this.#notifyOff()
    if (!this.#closed || this.#ipCounted) this.#deps.kernel?.observe('imap_disconnect', this.#target())
    this.#closed = true
    this.#releaseLogin?.()
    this.#releaseLogin = null
    this.#unwatch?.()
    this.#unwatch = null
    this.#sasl?.exchange.abort()
    this.#sasl = null
    await this.#streaming?.writer.abort().catch(() => undefined)
    this.#streaming = null
    const shared = this.#deps.shared
    if (this.#ipCounted) ImapShared.count(shared.perIp, this.#conn.info.remote.ip, -1)
    this.#ipCounted = false
    if (this.#counted && this.#account) ImapShared.count(shared.perAccount, this.#account, -1)
    this.#counted = false
    const accounts = this.#accounts
    this.#accounts = null
    await accounts?.close()
  }

  // literals

  async #literal(e: Extract<ImapEngineEvent, { type: 'literal-announced' }>): Promise<void> {
    const message = e.command === 'APPEND' || e.command === 'REPLACE'
    const refuse = (text: string, code?: ResponseCode['code']) =>
      this.#conn.submit({
        type: 'reject-literal',
        response: e.tag
          ? tagged(e.tag, 'NO', text, code ? ({ code } as ResponseCode) : undefined)
          : { type: 'status', status: 'BAD', text },
      })
    if (message && e.size > this.#s.appendLimit) {
      refuse('Message too large', 'TOOBIG')
      return
    }
    // an unauthenticated client needs literals only for LOGIN, AUTHENTICATE and ID: no reason to buffer more
    if (this.#state === 'not-authenticated' && e.size > PRE_AUTH_LITERAL_MAX) {
      refuse('Literal too large before authentication', 'LIMIT')
      return
    }
    const kernel = this.#deps.kernel
    if (message && kernel && this.#state !== 'not-authenticated') {
      // before any literal byte is read (08 §3): quota, size, policy
      const append = { mailbox: null, mailboxName: '', size: e.size, flags: [] }
      const d = (await kernel.decide('imap_append', this.#target(), append)).decision
      if (d && (d.action === 'reject' || d.action === 'tempfail')) {
        refuse(decisionText(d, 'Message refused'), d.action === 'tempfail' ? 'UNAVAILABLE' : undefined)
        return
      }
    }
    if (e.streamed) {
      if (!message || !this.#accounts) {
        refuse('Literal too large', 'LIMIT')
        return
      }
      this.#streaming = {
        writer: this.#accounts.own.blobWriter(this.#conn.signal),
        binary: e.binary,
        nul: false,
        failed: null,
      }
    }
    this.#conn.submit({ type: 'accept-literal' })
  }

  async #chunk(bytes: Uint8Array, final: boolean): Promise<void> {
    const s = this.#streaming
    if (s) {
      // RFC 9051 literal = *CHAR8: NUL needs literal8 (RFC 3516); the parser checks buffered literals
      if (!s.binary && bytes.includes(0)) s.nul = true
      if (!s.nul && !s.failed) await s.writer.write(bytes).catch((err: unknown) => (s.failed = err))
      if (final) {
        this.#streaming = null
        this.#streamed.push(
          s.nul || s.failed
            ? s.writer.abort().then(() => (s.nul ? { nul: true as const } : { error: s.failed }))
            : s.writer.commit(this.#conn.signal).catch((error: unknown) => ({ error })),
        )
      }
    }
    if (!final) this.#conn.submit({ type: 'literal-ack' })
  }

  // command dispatch

  async #command(cmd: Command, id: CommandId): Promise<void> {
    this.#conn.rebind({ cmd_id: id })
    this.#log = this.#conn.log
    const started = performance.now()
    this.#cmdId = id
    this.#busy = true
    // NOTIFY work already past its busy check may still sync the view and send EXPUNGE: it must end first
    await this.#notifyWork
    let reply: Reply
    try {
      reply = (await this.#commandHook(cmd)) ?? (await this.#dispatch(cmd))
    } catch (err) {
      // RFC 4314 §5.1.1: the selected mailbox no longer known (access revoked) is a refusal, not a disappearance
      const revoked = this.#state === 'selected' && SELECTED_STATE.has(cmd.name) && hidden(err)
      reply = {
        responses: [
          revoked ? tagged(cmd.tag, 'NO', 'Permission denied', { code: 'NOPERM' }) : this.#failure(cmd.tag, err),
        ],
      }
    } finally {
      this.#streamed = []
    }
    if (reply) {
      const responses = reply.responses
      const last = responses.at(-1)
      if (last?.type === 'tagged' && this.#state === 'selected' && !this.#closed) {
        try {
          const updates = await this.#sync(!NO_EXPUNGE.has(cmd.name) || ('uid' in cmd && cmd.uid === true))
          updates.push(...(await this.#contextUpdates()))
          responses.splice(responses.length - 1, 0, ...updates)
        } catch (err) {
          this.#log.warn(`sync failed: ${(err as Error).message}`)
        }
      }
      if (last?.type === 'tagged' && this.#notify && !this.#closed)
        responses.splice(responses.length - 1, 0, ...(await this.#notifications().catch(() => [])))
      if (this.#view?.deleted) {
        this.#send([{ type: 'status', status: 'BYE', text: 'Selected mailbox was deleted' }])
        this.#conn.submit({ type: 'logout' })
        this.#closed = true
      } else {
        this.#send(responses)
        if (reply.after) this.#conn.submit(reply.after)
      }
      const status = last?.type === 'tagged' ? last.status : '-'
      const durationMs = performance.now() - started
      this.#log.info(`${cmd.name} tag=${cmd.tag} ${status} ms=${durationMs.toFixed(1)}`)
      publishDiagnostic('haraka:command', {
        protocol: 'imap',
        command: cmd.name,
        status,
        durationMs,
        session: this.#conn.id,
        txn: null,
      })
    }
    this.#busy = false
    if (this.#expired) return this.#expire()
    if (this.#notifyDirty && !this.#idle) this.#notifyBeacon()
  }

  /** `imap_capabilities` (transform) may add or remove capabilities, e.g. for one tenant. */
  async #capabilityCommand(tag: string): Promise<Reply> {
    let caps: readonly string[] = this.capabilities()
    const kernel = this.#deps.kernel
    if (kernel) caps = (await kernel.transform('imap_capabilities', this.#target(), caps as ImapCapability[])).value
    return { responses: [{ type: 'CAPABILITY', capabilities: [...caps] }, tagged(tag, 'OK', 'Capability completed')] }
  }

  /** `imap_command` (08 §3): per-command policy, and plugins answering `X-UNKNOWN` commands with `reply`. */
  async #commandHook(cmd: Command): Promise<Reply | undefined> {
    const kernel = this.#deps.kernel
    if (!kernel) return undefined
    const d = (await kernel.decide('imap_command', this.#target(), cmd)).decision
    if (!d) return undefined
    if (d.action === 'reply') {
      const code = d.reply.code
      const text = d.reply.lines.join(' ')
      const status = code < 400 ? 'OK' : 'NO'
      return {
        responses: [tagged(cmd.tag, status, text, code >= 400 && code < 500 ? { code: 'UNAVAILABLE' } : undefined)],
      }
    }
    return this.#refusal(cmd.tag, d, 'Command refused')
  }

  /** A refusing decision as IMAP: reject = NO, tempfail = NO [UNAVAILABLE] (00 §9.1), disconnect = BYE. */
  #refusal(tag: string, d: Decision, fallback: string): Reply {
    const text = decisionText(d, fallback)
    if (d.action === 'disconnect' || ('disconnect' in d && d.disconnect === true)) {
      this.#closed = true
      return {
        responses: [{ type: 'status', status: 'BYE', text }, tagged(tag, 'NO', text)],
        after: { type: 'logout' },
      }
    }
    return { responses: [tagged(tag, 'NO', text, d.action === 'tempfail' ? { code: 'UNAVAILABLE' } : undefined)] }
  }

  #failure(tag: string, err: unknown): Response {
    if (err instanceof Failure) return tagged(tag, err.status, err.message, err.code)
    if (err instanceof InvalidSet) return tagged(tag, 'BAD', 'Error in IMAP command: Invalid messageset')
    if (err instanceof UnsupportedKey) return tagged(tag, 'NO', err.message, { code: 'CANNOT' })
    if (err instanceof SearchRefused) return tagged(tag, 'BAD', err.message)
    if (err instanceof UnknownCte) return tagged(tag, 'NO', err.message, { code: 'UNKNOWN-CTE' })
    const store = storeFailure(err)
    if (store) {
      if (!(err as StoreError).temporary && store.code?.code === 'SERVERBUG')
        this.#log.error('store invariant', err as Error)
      return tagged(tag, 'NO', store.text, store.code)
    }
    this.#log.error('command failed', err instanceof Error ? err : new Error(String(err)))
    return tagged(tag, 'NO', 'Internal error', { code: 'SERVERBUG' })
  }

  #dispatch(cmd: Command): Promise<Reply> | Reply {
    switch (cmd.name) {
      case 'CAPABILITY':
        return this.#capabilityCommand(cmd.tag)
      case 'NOOP':
      case 'CHECK':
        return { responses: [tagged(cmd.tag, 'OK', `${cmd.name} completed`)] }
      case 'LOGOUT':
        this.#closed = true
        return {
          responses: [
            { type: 'status', status: 'BYE', text: 'Logging out' },
            tagged(cmd.tag, 'OK', 'Logout completed'),
          ],
          after: { type: 'logout' },
        }
      case 'ID':
        return {
          responses: [
            {
              type: 'ID',
              params: new Map([
                ['name', 'Haraka'],
                ['vendor', 'Haraka'],
              ]),
            },
            tagged(cmd.tag, 'OK', 'ID completed'),
          ],
        }
      case 'STARTTLS':
        if (this.#tls || !this.#s.starttls) return { responses: [tagged(cmd.tag, 'BAD', 'TLS is not available')] }
        return { responses: [tagged(cmd.tag, 'OK', 'Begin TLS negotiation now')], after: { type: 'starttls' } }
      case 'LOGIN':
        return this.#login(cmd)
      case 'AUTHENTICATE':
        return this.#authenticate(cmd)
      case 'ENABLE':
        return this.#enable(cmd)
      case 'COMPRESS':
        if (this.#compressed)
          return { responses: [tagged(cmd.tag, 'NO', 'Compression is active', { code: 'COMPRESSIONACTIVE' })] }
        if (!this.#s.compress) return { responses: [tagged(cmd.tag, 'BAD', 'COMPRESS is not available')] }
        this.#compressed = true
        return { responses: [tagged(cmd.tag, 'OK', 'DEFLATE active')], after: { type: 'compress' } }
      case 'NAMESPACE':
        return {
          responses: [
            { type: 'NAMESPACE', ...namespaceResponse(DELIMITER, this.#s.namespaces) },
            tagged(cmd.tag, 'OK', 'Namespace completed'),
          ],
        }
      case 'SELECT':
      case 'EXAMINE':
        return this.#select(cmd)
      case 'CREATE':
        return this.#create(cmd)
      case 'DELETE':
        return this.#delete(cmd as Cmd<'DELETE'>)
      case 'RENAME':
        return this.#rename(cmd)
      case 'SUBSCRIBE':
      case 'UNSUBSCRIBE':
        return this.#subscribe(cmd as Cmd<'SUBSCRIBE' | 'UNSUBSCRIBE'>)
      case 'LIST':
        return this.#list(cmd)
      case 'LSUB':
        return this.#lsub(cmd)
      case 'STATUS':
        return this.#statusCmd(cmd)
      case 'APPEND':
        return this.#append(cmd)
      case 'IDLE':
        return this.#idleStart(cmd)
      case 'CLOSE':
      case 'UNSELECT':
        return this.#close(cmd as Cmd<'CLOSE' | 'UNSELECT'>)
      case 'EXPUNGE':
        return this.#expunge(cmd)
      case 'SEARCH':
        return this.#search(cmd)
      case 'FETCH':
        return this.#fetch(cmd)
      case 'STORE':
        return this.#storeCmd(cmd)
      case 'COPY':
      case 'MOVE':
        return this.#copy(cmd)
      case 'SORT':
        return this.#sort(cmd)
      case 'THREAD':
        return this.#thread(cmd)
      case 'GETQUOTA':
      case 'GETQUOTAROOT':
      case 'SETQUOTA':
        return this.#quota(cmd)
      case 'GETACL':
      case 'SETACL':
      case 'DELETEACL':
      case 'LISTRIGHTS':
      case 'MYRIGHTS':
        return this.#acl(cmd)
      case 'GETMETADATA':
      case 'SETMETADATA':
        return this.#metadata(cmd)
      case 'REPLACE':
        return this.#replace(cmd)
      case 'GETJMAPACCESS':
        if (!this.#s.jmapUrl) return { responses: [tagged(cmd.tag, 'BAD', 'JMAP is not available')] }
        return {
          responses: [{ type: 'JMAPACCESS', url: this.#s.jmapUrl }, tagged(cmd.tag, 'OK', 'JMAP access completed')],
        }
      case 'UIDBATCHES':
        return this.#uidBatches(cmd)
      case 'ESEARCH':
        return this.#multisearch(cmd)
      case 'NOTIFY':
        return this.#notifyCmd(cmd)
      case 'GENURLAUTH':
        return this.#genurlauth(cmd)
      case 'URLFETCH':
        return this.#urlfetch(cmd)
      case 'RESETKEY':
        return this.#resetkey(cmd)
      case 'CANCELUPDATE':
        for (const tag of cmd.tags) this.#updates.delete(tag)
        return { responses: [tagged(cmd.tag, 'OK', 'Updates cancelled')] }
      default:
        return {
          responses: [tagged(cmd.tag, 'BAD', `Unknown command ${cmd.name === 'X-UNKNOWN' ? cmd.verb : cmd.name}`)],
        }
    }
  }

  // authentication (RFC 9051 §6.2)

  /** The own account. */
  get #st(): MailView {
    return (this.#accounts as SessionAccounts).own
  }

  get #acc(): SessionAccounts {
    return this.#accounts as SessionAccounts
  }

  /** The selected mailbox's account. */
  get #vs(): MailView {
    return (this.#sel as Selection).store
  }

  async #login(cmd: Cmd<'LOGIN'>): Promise<Reply> {
    if (this.#loginDisabled) no('LOGIN is disabled before STARTTLS', 'PRIVACYREQUIRED')
    const result = await this.#deps.sasl.verifyPassword(
      cmd.username,
      cmd.password,
      this.#saslContext(),
      this.#conn.signal,
    )
    if (!result.ok) return this.#authFailed(cmd.tag, cmd.username, result.reason)
    return this.#loggedIn(cmd.tag, result.identity)
  }

  #authFailed(tag: string, username: string, reason: string): Reply {
    this.#authFailures++
    this.#log.notice(`auth failed user=${JSON.stringify(username)} reason=${reason}`)
    const temporary = reason === 'temporary' || reason === 'too-many-attempts'
    const response =
      reason === 'mechanism-unavailable'
        ? tagged(tag, 'NO', 'Authentication needs TLS', { code: 'PRIVACYREQUIRED' })
        : tagged(tag, 'NO', temporary ? 'Temporary authentication failure' : 'Authentication failed', {
            code: temporary ? 'UNAVAILABLE' : 'AUTHENTICATIONFAILED',
          })
    if (this.#authFailures < this.#s.maxAuthFailures) return { responses: [response] }
    this.#closed = true
    return {
      responses: [response, { type: 'status', status: 'BYE', text: 'Too many authentication failures' }],
      after: { type: 'logout' },
    }
  }

  async #authenticate(cmd: Cmd<'AUTHENTICATE'>): Promise<Reply> {
    const mechanism = cmd.mechanism.toUpperCase()
    const ctx = this.#saslContext()
    if (this.#loginDisabled && PASSWORD_MECHANISMS.has(mechanism))
      no(`${mechanism} is disabled before STARTTLS`, 'PRIVACYREQUIRED')
    if (!this.#deps.sasl.mechanisms(ctx).includes(mechanism)) no('Unsupported authentication mechanism', 'CANNOT')
    const exchange = this.#deps.sasl.start(mechanism, ctx)
    if (!exchange) return no('Unsupported authentication mechanism', 'CANNOT')
    this.#sasl = { tag: cmd.tag, exchange }
    const initial =
      cmd.initialResponse === null
        ? null
        : cmd.initialResponse === '='
          ? new Uint8Array(0)
          : Buffer.from(cmd.initialResponse, 'base64')
    return this.#saslStep(initial)
  }

  async #saslStep(response: Uint8Array | null): Promise<Reply> {
    const sasl = this.#sasl as { tag: string; exchange: SaslExchange }
    const step = await sasl.exchange.step(response, this.#conn.signal).catch((err: unknown) => {
      this.#sasl = null
      throw err
    })
    if (step.type === 'challenge') {
      this.#conn.submit({ type: 'mode', mode: 'authenticate' })
      this.#send([{ type: 'continue', text: b64(step.data) }])
      return null
    }
    this.#sasl = null
    this.#conn.submit({ type: 'mode', mode: 'command' })
    if (step.type === 'failure') return this.#authFailed(sasl.tag, '', step.reason)
    return this.#loggedIn(sasl.tag, step.identity)
  }

  async #authLine(line: string): Promise<void> {
    const sasl = this.#sasl
    if (!sasl) return
    let reply: Reply
    if (line === '*') {
      sasl.exchange.abort()
      this.#sasl = null
      this.#conn.submit({ type: 'mode', mode: 'command' })
      reply = { responses: [tagged(sasl.tag, 'BAD', 'Authentication aborted')] }
    } else if (!BASE64.test(line)) {
      sasl.exchange.abort()
      this.#sasl = null
      this.#conn.submit({ type: 'mode', mode: 'command' })
      reply = { responses: [tagged(sasl.tag, 'BAD', 'Invalid base64 data')] }
    } else {
      try {
        reply = await this.#saslStep(Buffer.from(line, 'base64'))
      } catch (err) {
        this.#conn.submit({ type: 'mode', mode: 'command' })
        reply = { responses: [this.#failure(sasl.tag, err)] }
      }
    }
    if (reply) {
      this.#send(reply.responses)
      if (reply.after) this.#conn.submit(reply.after)
    }
  }

  async #loggedIn(tag: string, identity: AuthIdentity): Promise<Reply> {
    const account = identity.account
    if (!account) return no('No mailbox for this user', 'AUTHORIZATIONFAILED')
    const verdict = (await this.#deps.kernel?.decide('imap_auth', this.#target(), identity))?.decision
    if (verdict && verdict.action !== 'accept') {
      const refused = this.#refusal(tag, verdict, 'Not allowed to log in')
      const last = refused?.responses.at(-1)
      if (verdict.action === 'reject' && last?.type === 'tagged' && !last.code)
        refused?.responses.splice(-1, 1, { ...last, code: { code: 'AUTHORIZATIONFAILED' } })
      return refused
    }
    const shared = this.#deps.shared
    if (ImapShared.count(shared.perAccount, account, 1) > this.#s.sessionsPerAccount) {
      ImapShared.count(shared.perAccount, account, -1)
      return no('Too many sessions for this user', 'LIMIT')
    }
    this.#counted = true
    this.#account = account
    try {
      const actor = await this.#deps.sharing.actor(identity.principal, this.#conn.signal)
      // the owner's first open creates an account the directory knows and the store has not seen
      const own = await this.#deps.sharing.openMail(actor, account, this.#conn.signal)
      this.#accounts = new SessionAccounts(this.#deps.sharing, actor, own, this.#s.namespaces, this.#conn.signal)
    } catch (err) {
      ImapShared.count(shared.perAccount, account, -1)
      this.#account = null
      throw err
    }
    this.#principal = identity.principal
    this.#identity = identity
    this.#state = 'authenticated'
    this.#conn.rebind({ account })
    this.#log = this.#conn.log
    this.#conn.submit({ type: 'state', state: 'authenticated' })
    this.#log.info(`login user=${JSON.stringify(identity.username)} mechanism=${identity.mechanism}`)
    this.#holdLogin(identity)
    return { responses: [tagged(tag, 'OK', 'Logged in', { code: 'CAPABILITY', capabilities: this.capabilities() })] }
  }

  /**
   * The session lasts while its login holds (`SaslService.holds`: password not changed, app password or token not
   * revoked, account enabled): checked on every credential change in this process and every `recheckMs`.
   */
  #holdLogin(identity: AuthIdentity): void {
    const holds = this.#deps.sasl.holds?.bind(this.#deps.sasl)
    if (!holds) return
    let checking = false
    const check = async () => {
      if (checking || this.#closed || this.#expired) return
      checking = true
      try {
        if (await holds(identity, this.#conn.signal)) return
        this.#expired = true
        if (!this.#busy) this.#expire()
      } catch (err) {
        this.#log.warn(`re-checking the login failed: ${(err as Error).message}`)
      } finally {
        checking = false
      }
    }
    const timer = setInterval(() => void check(), this.#deps.recheckMs ?? 60_000)
    timer.unref()
    const unsubscribe =
      this.#deps.credentialEvents?.subscribe((principal) => {
        if (principal === identity.principal) void check()
      }) ?? (() => {})
    this.#releaseLogin = () => {
      clearInterval(timer)
      unsubscribe()
    }
  }

  /** RFC 5530 EXPIRED: access is no longer permitted with the credentials this session logged in with. */
  #expire(): void {
    if (this.#closed) return
    this.#log.notice('credentials changed: logging out')
    this.#send([
      { type: 'status', status: 'BYE', code: { code: 'EXPIRED' }, text: 'Credentials changed; log in again' },
    ])
    this.#conn.submit({ type: 'logout' })
    this.#closed = true
    this.#releaseLogin?.()
    this.#releaseLogin = null
  }

  #enable(cmd: Cmd<'ENABLE'>): Reply {
    const now: string[] = []
    const out: Response[] = []
    const add = (cap: string) => {
      if (this.#enabled.has(cap)) return
      this.#enabled.add(cap)
      now.push(cap)
    }
    for (const raw of cmd.capabilities) {
      const cap = raw.toUpperCase()
      if (cap === 'CONDSTORE' && this.#s.condstore) add('CONDSTORE')
      else if (cap === 'QRESYNC' && this.#s.qresync) {
        add('QRESYNC')
        this.#enabled.add('CONDSTORE')
      } else if (cap === 'UTF8=ACCEPT') add('UTF8=ACCEPT')
      else if (cap === 'IMAP4REV2' && this.#s.rev2) add('IMAP4rev2')
      else if (cap === 'UIDONLY' && this.#s.uidonly) add('UIDONLY')
    }
    if (now.length) {
      this.#conn.submit({
        type: 'enable',
        utf8Accept: now.includes('UTF8=ACCEPT') || now.includes('IMAP4rev2'),
        uidOnly: now.includes('UIDONLY'),
        rev2: now.includes('IMAP4rev2'),
        enabled: now,
      })
    }
    out.push({ type: 'ENABLED', capabilities: now })
    if (this.#view && (now.includes('CONDSTORE') || now.includes('QRESYNC')))
      out.push({
        type: 'status',
        status: 'OK',
        code: { code: 'HIGHESTMODSEQ', modseq: this.#view.highestModseq },
        text: 'Highest',
      })
    out.push(tagged(cmd.tag, 'OK', 'Enabled'))
    return { responses: out }
  }

  /** A CONDSTORE-enabling command (RFC 7162 §3.1) turns it on; the first one reports HIGHESTMODSEQ. */
  #enableCondstore(out: Response[]): void {
    if (this.#condstore || !this.#s.condstore) return
    this.#enabled.add('CONDSTORE')
    if (this.#view)
      out.push({
        type: 'status',
        status: 'OK',
        code: { code: 'HIGHESTMODSEQ', modseq: this.#view.highestModseq },
        text: 'Highest',
      })
  }

  get #condstore(): boolean {
    return this.#enabled.has('CONDSTORE')
  }

  get #qresync(): boolean {
    return this.#enabled.has('QRESYNC')
  }

  get #rev2(): boolean {
    return this.#enabled.has('IMAP4rev2')
  }

  /** The client accepts UTF-8 in headers (RFC 6855 §3); IMAP4rev2 always does. */
  get #utf8(): boolean {
    return this.#enabled.has('UTF8=ACCEPT') || this.#rev2
  }

  // mailboxes (RFC 9051 §6.3)

  /**
   * A mailbox by wire name, in whichever account holds it. Unknown and missing are one answer: an owner the
   * actor sees nothing of, a namespace placeholder and a mailbox without a known right all say it does not exist.
   */
  async #find(name: MailboxName | string, missing: ResponseCode['code'] = 'NONEXISTENT'): Promise<Found> {
    const place = await this.#acc.resolve(typeof name === 'string' ? name : name.name)
    const mb = typeof place === 'string' ? null : await place.view.find(place.path, this.#conn.signal)
    if (!mb) return no(NO_MAILBOX, missing)
    const p = place as Place
    return { view: p.view, prefix: p.prefix, mb, name: p.prefix + mb.name }
  }

  #deselect(): void {
    this.#updates.clear()
    this.#unwatch?.()
    this.#unwatch = null
    this.#view = null
    this.#sel = null
    this.#dirty = false
  }

  async #select(cmd: Cmd<'SELECT' | 'EXAMINE'>): Promise<Reply> {
    const out: Response[] = []
    if (this.#view) {
      this.#deselect()
      this.#state = 'authenticated'
      this.#conn.submit({ type: 'state', state: 'authenticated' })
      if (this.#rev2 || this.#qresync)
        out.push({ type: 'status', status: 'OK', code: { code: 'CLOSED' }, text: 'Previous mailbox closed' })
    }
    try {
      return await this.#open(cmd, out)
    } catch (err) {
      return { responses: [...out, this.#failure(cmd.tag, err)] }
    }
  }

  async #open(cmd: Cmd<'SELECT' | 'EXAMINE'>, out: Response[]): Promise<Reply> {
    const q = cmd.params.qresync
    if (q && !this.#qresync) bad('QRESYNC is not enabled')
    if (cmd.params.condstore && this.#s.condstore && !this.#condstore) this.#enabled.add('CONDSTORE')
    const found = await this.#find(cmd.mailbox)
    const { mb, view: store } = found
    if (!mb.selectable) no('Mailbox is not selectable', 'CANNOT')
    // watch before reading: a change committed while the mailbox is read marks the view dirty instead of going unseen
    const unwatch = store.watch({ type: 'selected', mailbox: mb.id }, () => this.#beacon(), this.#conn.signal)
    try {
      return await this.#opened(cmd, out, found, unwatch)
    } catch (err) {
      unwatch()
      throw err
    }
  }

  /** SELECT/EXAMINE once the mailbox is found and watched; the session keeps `unwatch` if it succeeds. */
  async #opened(cmd: Cmd<'SELECT' | 'EXAMINE'>, out: Response[], found: Found, unwatch: () => void): Promise<Reply> {
    const q = cmd.params.qresync
    const { mb, view: store } = found
    const readOnly = cmd.name === 'EXAMINE'
    const sel = await store.select(mb.id, q ? { qresync: this.#qresyncParams(q) } : {}, this.#conn.signal)
    const rights = await store.myRights(mb.id, this.#conn.signal)
    const info = sel.info
    const view = new View(mb, readOnly, sel.uids, info.uidNext, info.highestModseq)
    view.recentTo = sel.uids[sel.uids.length - 1] ?? 0
    // rev1 `\Recent` (RFC 3501 §2.3.2): the store owns the mark, so one session gets each message across workers
    view.recentAbove = await store.claimRecent(mb.id, readOnly ? 0 : view.recentTo, this.#conn.signal)
    for (const k of info.keywords) view.keywords.set(k.toLowerCase(), k)
    this.#sel = { store, prefix: found.prefix, rights }
    out.push(...this.#flagsResponses(view))
    out.push({ type: 'EXISTS', count: view.exists })
    if (!this.#rev2) {
      out.push({ type: 'RECENT', count: view.recentCount })
      const unseen = info.firstUnseen === null ? undefined : view.uidToSeq(info.firstUnseen)
      if (unseen)
        out.push({ type: 'status', status: 'OK', code: { code: 'UNSEEN', seq: unseen }, text: `First unseen` })
    }
    out.push({
      type: 'status',
      status: 'OK',
      code: { code: 'UIDVALIDITY', uidValidity: info.uidValidity },
      text: 'UIDs valid',
    })
    out.push({ type: 'status', status: 'OK', code: { code: 'UIDNEXT', uid: info.uidNext }, text: 'Predicted next UID' })
    if (this.#s.condstore)
      out.push({
        type: 'status',
        status: 'OK',
        code: { code: 'HIGHESTMODSEQ', modseq: info.highestModseq },
        text: 'Highest',
      })
    out.push({ type: 'status', status: 'OK', code: { code: 'MAILBOXID', id: mb.id }, text: 'Ok' })
    if (this.#s.urlauth)
      out.push({ type: 'status', status: 'OK', code: { code: 'URLMECH', mechanisms: ['INTERNAL'] }, text: 'URLAUTH' })
    if (q && sel.vanished?.ranges.length) {
      const gone = [...uidsOf(sel.vanished)]
      if (gone.length) out.push({ type: 'VANISHED', earlier: true, uids: formatSet(gone) })
    }
    if (q && sel.changed) {
      for await (const page of sel.changed) {
        for (const m of page) {
          const seq = view.uidToSeq(m.uid)
          if (seq === undefined) continue
          out.push({ type: 'FETCH', seq, items: this.#flagItems(view, m, true) })
        }
      }
    }
    this.#view = view
    this.#state = 'selected'
    this.#conn.submit({ type: 'state', state: 'selected' })
    this.#unwatch = unwatch
    const writes = !readOnly && hasAnyRight(rights, store.settings.seen === 'shared' ? 'iewts' : 'iewt')
    out.push(tagged(cmd.tag, 'OK', `${cmd.name} completed`, { code: writes ? 'READ-WRITE' : 'READ-ONLY' }))
    return { responses: out }
  }

  #qresyncParams(q: NonNullable<Cmd<'SELECT'>['params']['qresync']>) {
    const ranges = (set: SequenceSet | undefined): [number, number][] =>
      set && set.type === 'set'
        ? set.ranges.map(([a, b]) => {
            const x = a === '*' ? 0xffff_ffff : a
            const y = b === '*' ? 0xffff_ffff : b
            return [Math.min(x, y), Math.max(x, y)] as [number, number]
          })
        : []
    const known = q.knownUids ? { knownUids: unionRanges(ranges(q.knownUids)) } : {}
    return { uidValidity: q.uidValidity, modseq: q.modseq, ...known }
  }

  /** Where CREATE and RENAME put a new name: never a namespace prefix or an owner's root. */
  async #newPlace(wire: string): Promise<Place> {
    const place = await this.#acc.resolve(wire.replace(/(?<!\/)\/+$/, ''))
    if (place === 'root') no('Cannot create a mailbox at a namespace root', 'CANNOT')
    // DESIGN §6 imap.create.top: an account the actor sees nothing of refuses as one it may not create in
    if (place === 'unknown') no('Permission denied', 'NOPERM')
    return place as Place
  }

  async #create(cmd: Cmd<'CREATE'>): Promise<Reply> {
    const { view, path } = await this.#newPlace(cmd.mailbox.name)
    if (path === 'INBOX') no('INBOX already exists', 'ALREADYEXISTS')
    const use = cmd.use.map((u) => [...SPECIAL_USE].find((s) => s.toLowerCase() === u.toLowerCase()) ?? u)
    if (use.some((u) => !SPECIAL_USE.has(u))) no('Unsupported special-use attribute', 'USEATTR')
    // RFC 8621 §2: a special use is a JMAP role, held by one mailbox at most
    if (use.length && (await view.mailboxes(this.#conn.signal)).some((m) => m.specialUse.some((u) => use.includes(u))))
      no('Another mailbox has that special use', 'USEATTR')
    await view
      .createMailbox(path, use.length ? { specialUse: use as never } : {}, this.#origin(), this.#conn.signal)
      .catch(asNoPerm)
    return { responses: [tagged(cmd.tag, 'OK', 'Create completed')] }
  }

  async #delete(cmd: Cmd<'DELETE'>): Promise<Reply> {
    const { view, mb } = await this.#find(cmd.mailbox)
    if (mb.name === 'INBOX') no('INBOX cannot be deleted', 'CANNOT')
    // RFC 9051 §6.3.5: the store keeps hierarchy names, so a parent is refused while it has children
    const all = await view.mailboxes(this.#conn.signal)
    if (all.some((m) => m.name.startsWith(`${mb.name}${DELIMITER}`))) no('Mailbox has children', 'HASCHILDREN')
    await view.deleteMailbox(mb.id, this.#origin(), this.#conn.signal)
    if (this.#sel?.store === view && this.#view?.mailbox.id === mb.id) {
      this.#deselect()
      this.#state = 'authenticated'
      this.#conn.submit({ type: 'state', state: 'authenticated' })
    }
    return { responses: [tagged(cmd.tag, 'OK', 'Delete completed')] }
  }

  async #rename(cmd: Cmd<'RENAME'>): Promise<Reply> {
    const { view, mb } = await this.#find(cmd.from)
    const to = await this.#newPlace(cmd.to.name)
    if (to.view !== view) no('Cannot rename a mailbox into another account', 'CANNOT')
    if (to.path === 'INBOX') no('Target mailbox already exists', 'ALREADYEXISTS')
    await view.renameMailbox(mb.id, to.path, this.#origin(), this.#conn.signal)
    return { responses: [tagged(cmd.tag, 'OK', 'Rename completed')] }
  }

  /** Subscriptions are the actor's own in every account (RFC 8621 §2); UNSUBSCRIBE needs no right. */
  async #subscribe(cmd: Cmd<'SUBSCRIBE' | 'UNSUBSCRIBE'>): Promise<Reply> {
    const on = cmd.name === 'SUBSCRIBE'
    if (on) {
      const { view, mb } = await this.#find(cmd.mailbox)
      await view.subscribe(mb.name, true, this.#conn.signal)
    } else {
      const place = await this.#acc.resolve(cmd.mailbox.name)
      if (typeof place !== 'string') await place.view.subscribe(place.path, false, this.#conn.signal)
    }
    return { responses: [tagged(cmd.tag, 'OK', `${cmd.name} completed`)] }
  }

  async #list(cmd: Cmd<'LIST'>): Promise<Reply> {
    const out: Response[] = []
    const ret = new Set(cmd.return.map((r) => r.option))
    const statusItems = (cmd.return.find((r) => r.option === 'STATUS') as { items: StatusItem[] } | undefined)?.items
    const extended = cmd.select.length > 0 || cmd.return.length > 0
    const reference = cmd.reference.name
    if (cmd.patterns.length === 1 && cmd.patterns[0]?.name === '' && !extended) {
      out.push({ type: 'LIST', data: { attributes: ['\\Noselect'], delimiter: DELIMITER, mailbox: '' } })
      out.push(tagged(cmd.tag, 'OK', 'List completed'))
      return { responses: out }
    }
    const subscribedOnly = cmd.select.includes('SUBSCRIBED')
    const recursive = cmd.select.includes('RECURSIVEMATCH')
    const specialOnly = cmd.select.includes('SPECIAL-USE')
    const showSubscribed = subscribedOnly || ret.has('SUBSCRIBED')
    const matchers = cmd.patterns.map((p) => patternMatcher(canonicalPattern(reference, p.name)))
    const { entries, subscriptions } = await this.#listing()
    const matched = (name: string) => matchers.some((m) => m(name))
    for (const e of entries) {
      if (!matched(e.name)) continue
      const attrs: string[] = []
      // RFC 5258 §3.5: CHILDINFO names a subscribed descendant the patterns do not list themselves
      const childInfo =
        recursive && subscribedOnly && subscriptions.some((s) => s.startsWith(`${e.name}${DELIMITER}`) && !matched(s))
      if (subscribedOnly && !e.subscribed && !childInfo) continue
      if (!e.mailbox && !e.hasChildren && !subscribedOnly) continue
      if (specialOnly && !e.mailbox?.specialUse.length) continue
      if (!e.mailbox) attrs.push(extended && !e.placeholder ? '\\NonExistent' : '\\Noselect')
      else if (!e.mailbox.selectable) attrs.push('\\Noselect')
      if (e.mailbox || e.hasChildren) attrs.push(e.hasChildren ? '\\HasChildren' : '\\HasNoChildren')
      if (showSubscribed && e.subscribed) attrs.push('\\Subscribed')
      if (e.mailbox && (ret.has('SPECIAL-USE') || !extended || specialOnly)) attrs.push(...e.mailbox.specialUse)
      const data: ListResponseData = {
        attributes: attrs,
        delimiter: DELIMITER,
        mailbox: e.name,
        ...(childInfo ? { childInfo: ['SUBSCRIBED' as const] } : {}),
      }
      out.push({ type: 'LIST', data })
      const found = e.found
      if (!found) continue
      // a mailbox listed (`l`) but not readable (`r`) gets no STATUS (RFC 5819 §2) or METADATA
      if (statusItems && found.mb.selectable) {
        try {
          out.push(await this.#statusResponse(found, statusItems))
        } catch (err) {
          if (!(err instanceof StoreError)) throw err
        }
      }
      if (ret.has('MYRIGHTS'))
        out.push({
          type: 'MYRIGHTS',
          mailbox: e.name,
          rights: imapRights(await found.view.myRights(found.mb.id, this.#conn.signal)),
        })
      const meta = cmd.return.find((r) => r.option === 'METADATA') as
        | Extract<ListReturnOption, { option: 'METADATA' }>
        | undefined
      if (meta) {
        try {
          const values = await found.view.getMetadata(
            found.mb.id,
            meta.entries,
            { depth: meta.depth ?? 0, ...(meta.maxSize === undefined ? {} : { maxSize: meta.maxSize }) },
            this.#conn.signal,
          )
          out.push({
            type: 'METADATA',
            mailbox: e.name,
            entries: hideKeys(values).map((x) => ({ name: x.name, value: x.value })),
          })
        } catch (err) {
          if (!(err instanceof StoreError)) throw err
        }
      }
    }
    out.push(tagged(cmd.tag, 'OK', 'List completed'))
    return { responses: out }
  }

  async #lsub(cmd: Cmd<'LSUB'>): Promise<Reply> {
    const out: Response[] = []
    const match = patternMatcher(canonicalPattern(cmd.reference.name, cmd.pattern.name))
    for (const e of (await this.#listing()).entries) {
      if (!match(e.name)) continue
      if (!e.subscribed && !e.childSubscribed) continue
      if (!e.subscribed && !cmd.pattern.name.endsWith('%')) continue
      const attrs = e.subscribed && e.mailbox?.selectable !== false ? [] : ['\\Noselect']
      out.push({ type: 'LSUB', data: { attributes: attrs, delimiter: DELIMITER, mailbox: e.name } })
    }
    out.push(tagged(cmd.tag, 'OK', 'Lsub completed'))
    return { responses: out }
  }

  /**
   * Every name LIST reports, in every account: the own mailboxes, then per other account its namespace prefix and
   * owner root (`\Noselect` placeholders) and the mailboxes the actor may list. LIST never answers NO (RFC 4314 §4).
   */
  async #listing(): Promise<{ entries: ListedEntry[]; subscriptions: string[] }> {
    const signal = this.#conn.signal
    const entries: ListedEntry[] = []
    const subscriptions: string[] = []
    const roots = new Set<string>()
    for (const { view, prefix, account } of await this.#acc.all()) {
      const mailboxes = await view.mailboxes(signal)
      const subs = account ? mailboxes.filter((m) => m.subscribed).map((m) => m.name) : await view.subscriptions(signal)
      subscriptions.push(...subs.map((s) => prefix + s))
      if (account) {
        const ns = this.#s.namespaces[account.namespace as 'other' | 'shared']
        const childSubscribed = subs.length > 0
        if (!roots.has(ns)) entries.push(placeholder(ns, childSubscribed))
        roots.add(ns)
        if (mailboxes.length) entries.push(placeholder(prefix.slice(0, -DELIMITER.length), childSubscribed))
      }
      for (const e of listEntries(mailboxes, subs))
        entries.push({
          ...e,
          name: prefix + e.name,
          placeholder: false,
          found: e.mailbox ? { view, prefix, mb: e.mailbox, name: prefix + e.mailbox.name } : null,
        })
    }
    return { entries, subscriptions }
  }

  async #statusResponse(found: Found, items: readonly StatusItem[]): Promise<Response> {
    const { view, mb } = found
    const st = await view.status(mb.id, this.#conn.signal)
    const values = new Map<StatusItem, number | bigint | string>()
    for (const item of items) {
      switch (item) {
        case 'MESSAGES':
          values.set(item, st.messages)
          break
        case 'UIDNEXT':
          values.set(item, st.uidNext)
          break
        case 'UIDVALIDITY':
          values.set(item, st.uidValidity)
          break
        case 'UNSEEN':
          values.set(item, st.unseen)
          break
        case 'DELETED':
          values.set(item, st.deleted)
          break
        case 'SIZE':
          values.set(item, st.size)
          break
        case 'HIGHESTMODSEQ':
          values.set(item, st.highestModseq)
          break
        case 'APPENDLIMIT':
          values.set(item, st.appendLimit ?? this.#s.appendLimit)
          break
        case 'MAILBOXID':
          values.set(item, mb.id)
          break
        case 'RECENT': {
          const claimed = await view.claimRecent(mb.id, 0, this.#conn.signal)
          values.set(item, Math.max(0, st.uidNext - 1 > claimed ? await this.#countAbove(view, mb.id, claimed) : 0))
          break
        }
        case 'DELETED-STORAGE':
          values.set(item, await this.#deletedStorage(view, mb.id))
          break
      }
    }
    return { type: 'STATUS', mailbox: found.name, items: values }
  }

  async #countAbove(view: MailView, mailbox: MailboxId, uid: Uid): Promise<number> {
    const set = await view.search(mailbox, { key: 'uid', set: { ranges: [[uid + 1, 0xffff_ffff]] } }, this.#conn.signal)
    return set.ranges.reduce((n, [a, b]) => n + b - a + 1, 0)
  }

  async #deletedStorage(view: MailView, mailbox: MailboxId): Promise<number> {
    const set = await view.search(mailbox, { key: 'flag', flag: '\\Deleted', present: true }, this.#conn.signal)
    let bytes = 0
    for await (const page of view.fetchMeta(mailbox, set, ['size'], {}, this.#conn.signal))
      for (const m of page) bytes += m.size ?? 0
    return Math.ceil(bytes / 1024)
  }

  async #statusCmd(cmd: Cmd<'STATUS'>): Promise<Reply> {
    const found = await this.#find(cmd.mailbox)
    if (!found.mb.selectable) no('Mailbox is not selectable', 'CANNOT')
    return { responses: [await this.#statusResponse(found, cmd.items), tagged(cmd.tag, 'OK', 'Status completed')] }
  }

  // the view and untagged updates (RFC 9051 §7.5.1)

  #beacon(): void {
    this.#dirty = true
    this.#contextDirty = true
    if (this.#idle) this.#idleWork = this.#idleWork.then(() => this.#idleUpdate())
  }

  // NOTIFY (RFC 5465)

  /**
   * The group that governs a mailbox: the first that names it (§6); the selected mailbox matches `selected`.
   * `personal` and `inboxes` are the own account's (RFC 5465 §6.1); the other filters reach shared mailboxes too.
   */
  #groupOf(a: NotifyAccount, mailbox: MailboxId): NotifyGroup | null {
    const n = this.#notify
    if (!n) return null
    const selected = this.#isSelected(a.view, mailbox)
    for (const g of n.spec.groups) {
      const f = g.mailboxes.filter
      if (f === 'selected' || f === 'selected-delayed') {
        if (selected) return g
        continue
      }
      if (notifyMatches(a, a.view === this.#st, g, mailbox)) return g
    }
    return null
  }

  async #notifyCmd(cmd: Cmd<'NOTIFY'>): Promise<Reply> {
    if (!this.#s.notify || this.#s.disabled.includes('NOTIFY')) bad('NOTIFY is not available')
    this.#notifyOff()
    if (cmd.spec === 'NONE') return { responses: [tagged(cmd.tag, 'OK', 'Notify off')] }
    const spec = cmd.spec
    for (const g of spec.groups) {
      if (g.events === 'NONE') continue
      const sel = g.mailboxes.filter === 'selected' || g.mailboxes.filter === 'selected-delayed'
      // RFC 5465 §6: only message events for the selected mailbox; MessageNew and MessageExpunge go together
      if (sel && g.events.some((e) => !MESSAGE_EVENTS.has(e))) bad('Only message events with selected')
      if (g.events.includes('MessageNew') !== g.events.includes('MessageExpunge'))
        no('MessageNew and MessageExpunge go together', 'BADEVENT')
      if (g.events.includes('AnnotationChange')) no('AnnotationChange is not supported', 'BADEVENT')
    }
    const accounts: NotifyAccount[] = []
    for (const { view, prefix } of await this.#acc.all()) accounts.push(await this.#notifyAccount(view, prefix, true))
    this.#notify = { spec, accounts, pending: [] }
    this.#acc.onAccess = () => {
      this.#notifyWork = this.#notifyWork
        .then(() => this.#notifyAccess())
        .catch((err: unknown) => {
          this.#log.warn(`notify failed: ${(err as Error).message}`)
        })
    }
    // a grant while the accounts were read came before this listener
    this.#acc.onAccess()
    const out: Response[] = []
    if (spec.status) {
      for (const a of accounts)
        for (const id of a.selectable) {
          if (this.#isSelected(a.view, id)) continue
          const g = this.#groupOf(a, id)
          if (!g || g.events === 'NONE' || !g.events.includes('MessageNew')) continue
          const status = await this.#notifyStatus(a, id, g).catch(unlessRefused)
          if (status) out.push(status)
        }
    }
    out.push(tagged(cmd.tag, 'OK', 'Notify set'))
    return { responses: out }
  }

  #notifyOff(): void {
    for (const a of this.#notify?.accounts ?? []) a.unwatch()
    this.#notify = null
    if (this.#accounts) this.#accounts.onAccess = null
  }

  /**
   * One account NOTIFY follows. SH17: its changes arrive through its view, which drops what the actor may not see.
   * `known`: the client knows its mailboxes (from LIST); else they are announced as new (a share granted later).
   */
  async #notifyAccount(view: MailView, prefix: string, known: boolean): Promise<NotifyAccount> {
    const signal = this.#conn.signal
    // watch before reading the cursor: a change committed in between is pulled by the beacon it sends
    const unwatch = view.watch({ type: 'account' }, () => this.#notifyBeacon(), signal)
    try {
      const [all, head] = await Promise.all([view.mailboxes(signal), view.changesSince(2n ** 62n, 0, signal)])
      const own = view === this.#st
      const subscriptions = own ? await view.subscriptions(signal) : all.filter((m) => m.subscribed).map((m) => m.name)
      return {
        view,
        prefix,
        cursor: head.highest,
        names: new Map(known ? all.map((m) => [m.id, m.name]) : []),
        subscribed: new Set(subscriptions),
        unwatch,
        selectable: all.filter((m) => m.selectable).map((m) => m.id),
      }
    } catch (err) {
      unwatch()
      throw err
    }
  }

  /** A grant changed: follow accounts that became visible; their mailboxes appear as new ones (MailboxName). */
  async #notifyAccess(): Promise<void> {
    const n = this.#notify
    if (!n || this.#closed) return
    const followed = new Set(n.accounts.map((a) => a.view))
    const added: NotifyAccount[] = []
    for (const { view, prefix } of await this.#acc.all())
      if (!followed.has(view)) added.push(await this.#notifyAccount(view, prefix, false))
    if (!added.length || this.#notify !== n) return
    n.accounts.push(...added)
    const out: Response[] = []
    for (const a of added)
      for (const mb of await a.view.mailboxes(this.#conn.signal)) {
        a.names.set(mb.id, mb.name)
        const g = this.#groupOf(a, mb.id)
        if (g && g.events !== 'NONE' && g.events.includes('MailboxName'))
          out.push({ type: 'LIST', data: { attributes: [], delimiter: DELIMITER, mailbox: a.prefix + mb.name } })
      }
    if (!out.length) return
    n.pending.push(...out)
    this.#notifyBeacon()
  }

  async #notifyStatus(a: NotifyAccount, mailbox: MailboxId, g: NotifyGroup): Promise<Response> {
    const st = await a.view.status(mailbox, this.#conn.signal)
    const items = new Map<StatusItem, number | bigint | string>([
      ['MESSAGES', st.messages],
      ['UIDNEXT', st.uidNext],
      ['UIDVALIDITY', st.uidValidity],
    ])
    if (g.events !== 'NONE' && g.events.includes('FlagChange')) items.set('HIGHESTMODSEQ', st.highestModseq)
    return { type: 'STATUS', mailbox: a.prefix + (a.names.get(mailbox) ?? ''), items }
  }

  /** A beacon while NOTIFY is on: notify now unless a command runs (then at its end). */
  #notifyBeacon(): void {
    this.#notifyDirty = true
    if (this.#busy || this.#closed || !this.#notify) return
    this.#notifyWork = this.#notifyWork.then(async () => {
      if (this.#busy || this.#closed) return
      try {
        const out = await this.#notifications()
        const selected = this.#notify?.spec.groups.some((g) => g.mailboxes.filter === 'selected')
        if (selected && this.#view && !this.#idle) out.unshift(...(await this.#sync(true)))
        if (out.length) this.#send(out)
      } catch (err) {
        this.#log.warn(`notify failed: ${(err as Error).message}`)
      }
    })
  }

  /** Changes since each account's notify cursor as STATUS, LIST and METADATA responses for the other mailboxes (§5). */
  async #notifications(): Promise<Response[]> {
    const n = this.#notify
    if (!n || !this.#notifyDirty) return []
    this.#notifyDirty = false
    const out = n.pending.splice(0)
    for (const a of n.accounts) out.push(...(await this.#accountNotifications(n, a)))
    return out
  }

  async #accountNotifications(n: NotifyState, a: NotifyAccount): Promise<Response[]> {
    const status = new Map<MailboxId, NotifyGroup>()
    const out: Response[] = []
    const own = a.view === this.#st
    const wants = (mailbox: MailboxId, event: NotifyEvent) => {
      const g = this.#groupOf(a, mailbox)
      return g !== null && g.events !== 'NONE' && g.events.includes(event) ? g : null
    }
    const anyWants = (mailbox: MailboxId | null, event: NotifyEvent) =>
      (mailbox !== null && wants(mailbox, event) !== null) ||
      (own &&
        n.spec.groups.some((g) => g.mailboxes.filter === 'personal' && g.events !== 'NONE' && g.events.includes(event)))
    const list = (mailbox: string, attributes: string[], oldName?: string): Response => ({
      type: 'LIST',
      data: {
        attributes,
        delimiter: DELIMITER,
        mailbox: a.prefix + mailbox,
        ...(oldName === undefined ? {} : { oldName: a.prefix + oldName }),
      },
    })
    for (;;) {
      const r = await a.view.changesSince(a.cursor, 1000, this.#conn.signal)
      if (r.status === 'expired') {
        a.cursor = r.highest
        break
      }
      for (const c of r.changes) {
        const selected = c.mailbox !== null && this.#isSelected(a.view, c.mailbox)
        switch (c.type) {
          case 'append':
          case 'expunge':
          case 'flags': {
            const event = c.type === 'append' ? 'MessageNew' : c.type === 'expunge' ? 'MessageExpunge' : 'FlagChange'
            const g = selected ? null : wants(c.mailbox, event)
            if (g) status.set(c.mailbox, g)
            break
          }
          case 'mailbox-create':
            a.names.set(c.mailbox, c.name)
            if (anyWants(c.mailbox, 'MailboxName')) out.push(list(c.name, []))
            break
          case 'mailbox-rename':
            a.names.set(c.mailbox, c.to)
            if (anyWants(c.mailbox, 'MailboxName')) out.push(list(c.to, [], c.from))
            break
          case 'mailbox-delete': {
            const name = a.names.get(c.mailbox)
            if (name !== undefined && anyWants(c.mailbox, 'MailboxName')) out.push(list(name, ['\\NonExistent']))
            a.names.delete(c.mailbox)
            break
          }
          case 'mailbox-update': {
            const name = a.names.get(c.mailbox)
            if (name === undefined) {
              // an ACL change made the mailbox listable: it appears to the actor as a new mailbox
              const found = (await a.view.mailboxes(this.#conn.signal)).find((m) => m.id === c.mailbox)
              if (!found) break
              a.names.set(found.id, found.name)
              if (anyWants(found.id, 'MailboxName')) out.push(list(found.name, []))
              break
            }
            if (c.subscribed === undefined) break
            if (c.subscribed) a.subscribed.add(name)
            else a.subscribed.delete(name)
            if (anyWants(c.mailbox, 'SubscriptionChange')) out.push(list(name, c.subscribed ? ['\\Subscribed'] : []))
            break
          }
          case 'metadata': {
            if (isInternalMetadata(c.name)) break
            const event = c.mailbox === null ? 'ServerMetadataChange' : 'MailboxMetadataChange'
            if (anyWants(c.mailbox, event))
              out.push({
                type: 'METADATA',
                mailbox: c.mailbox === null ? '' : a.prefix + (a.names.get(c.mailbox) ?? ''),
                entries: [c.name],
              })
            break
          }
        }
      }
      const lastChange = r.changes.at(-1)
      a.cursor = r.more && lastChange ? lastChange.modseq : r.highest
      if (!r.more) break
    }
    for (const [mailbox, g] of status)
      if (a.names.has(mailbox)) {
        const s = await this.#notifyStatus(a, mailbox, g).catch(unlessRefused)
        if (s) out.push(s)
      }
    return out
  }

  /** Reads the change log into the view, then reports what may be reported now. */
  async #sync(expunge: boolean): Promise<Response[]> {
    const view = this.#view
    if (!view) return []
    if (this.#dirty) {
      this.#dirty = false
      await this.#pull(view)
    }
    return this.#flush(view, expunge)
  }

  async #pull(view: View): Promise<void> {
    const id = view.mailbox.id
    for (;;) {
      const r = await this.#vs.changesSince(view.cursor, 1000, this.#conn.signal)
      if (r.status === 'expired') {
        await this.#resync(view)
        view.cursor = r.highest
        return
      }
      for (const c of r.changes) {
        if (c.mailbox !== id) continue
        this.#contextDirty = true
        if (c.modseq > view.highestModseq) view.highestModseq = c.modseq
        switch (c.type) {
          case 'append':
            if (c.uid > view.maxUid) view.arrived.push(c.uid)
            break
          case 'expunge':
            for (const uid of uidsOf(c.uids)) {
              const at = view.arrived.indexOf(uid)
              if (at >= 0) view.arrived.splice(at, 1)
              else if (view.has(uid)) view.expunged.add(uid)
            }
            break
          case 'flags':
            for (const [a, b] of c.uids.ranges) {
              const [from, to] = view.span(a, b)
              for (let i = from; i < to; i++) view.changed.add(view.uids[i] as Uid)
            }
            break
          case 'mailbox-delete':
            // in another's account this is also a revoked `l` (the view cannot tell them apart): the session stays
            // selected and its commands answer NO [NOPERM]; the own mailbox gone ends the session
            if (this.#sel?.store === this.#st) view.deleted = true
            break
          case 'mailbox-rename':
            view.mailbox = { ...view.mailbox, name: c.to }
            break
        }
      }
      const last = r.changes.at(-1)
      view.cursor = r.more && last ? last.modseq : r.highest
      if (!r.more) return
    }
  }

  /** The change log no longer reaches back to the view: compare the UID lists instead (RFC 7162 allows it). */
  async #resync(view: View): Promise<void> {
    const sel = await this.#vs.select(view.mailbox.id, {}, this.#conn.signal)
    const now = new Set(sel.uids)
    for (const uid of view.uids) if (!now.has(uid)) view.expunged.add(uid)
    const max = view.maxUid
    for (const uid of sel.uids) if (uid > max) view.arrived.push(uid)
    for (const uid of view.uids) if (now.has(uid)) view.changed.add(uid)
    view.highestModseq = sel.info.highestModseq
  }

  async #flush(view: View, expunge: boolean): Promise<Response[]> {
    const out: Response[] = []
    if (expunge && view.expunged.size) out.push(...this.#expunged(view, view.expunged))
    if (view.arrived.length) {
      const arrived = view.arrived.splice(0)
      view.append(arrived)
      out.push({ type: 'EXISTS', count: view.exists })
      let max = 0
      for (const uid of arrived) if (uid > max) max = uid
      const before = await this.#vs.claimRecent(view.mailbox.id, view.readOnly ? 0 : max, this.#conn.signal)
      for (const uid of arrived) if (uid > before) view.recent.add(uid)
      if (!this.#rev2) out.push({ type: 'RECENT', count: view.recentCount })
    }
    if (view.changed.size) {
      const uids = [...view.changed].filter((u) => !view.expunged.has(u)).sort((a, b) => a - b)
      view.changed.clear()
      if (uids.length) {
        for await (const page of this.#vs.fetchMeta(
          view.mailbox.id,
          sortedUidSet(uids),
          ['flags', 'modseq'],
          {},
          this.#conn.signal,
        )) {
          for (const m of page) {
            const seen = view.reported.get(m.uid)
            if (seen !== undefined && m.modseq !== undefined && seen >= m.modseq) continue
            const seq = view.uidToSeq(m.uid)
            if (seq !== undefined) out.push({ type: 'FETCH', seq, items: this.#flagItems(view, m, this.#qresync) })
          }
        }
      }
    }
    view.reported.clear()
    return out
  }

  /** EXPUNGE responses (each sequence number valid when sent), or one VANISHED under QRESYNC (RFC 7162 §3.2.10). */
  #expunged(view: View, gone: Set<Uid>): Response[] {
    const uids = [...gone].filter((u) => view.has(u)).sort((a, b) => a - b)
    const out: Response[] = []
    // RFC 5267 §4.4: REMOVEFROM names the expunged messages by the numbers they had, so it goes first
    for (const [tag, u] of this.#updates) {
      const removed = uids.filter((uid) => u.results.delete(uid))
      if (removed.length)
        out.push({
          type: 'ESEARCH',
          data: {
            tag,
            uid: u.uid,
            removeFrom: [
              { position: 0, set: formatSet(u.uid ? removed : removed.map((x) => view.uidToSeq(x) as number)) },
            ],
          },
        })
    }
    const seqs = view.remove(new Set(uids))
    gone.clear()
    if (!uids.length) return out
    if (this.#qresync) out.push({ type: 'VANISHED', earlier: false, uids: formatSet(uids) })
    else for (const seq of seqs) out.push({ type: 'EXPUNGE', seq })
    return out
  }

  /** RFC 5267 UPDATE: re-runs each kept search after a change and reports what joined or left its result. */
  async #contextUpdates(): Promise<Response[]> {
    if (!this.#updates.size || !this.#contextDirty || !this.#view) return []
    this.#contextDirty = false
    const view = this.#view
    const out: Response[] = []
    for (const [tag, u] of this.#updates) {
      const now = new Set(await this.#matches(u.keys))
      const added = [...now].filter((x) => !u.results.has(x))
      const removed = [...u.results].filter((x) => !now.has(x))
      u.results = now
      const nums = (list: Uid[]) =>
        formatSet((u.uid ? list : list.map((x) => view.uidToSeq(x) as number)).sort((a, b) => a - b))
      if (!added.length && !removed.length) continue
      out.push({
        type: 'ESEARCH',
        data: {
          tag,
          uid: u.uid,
          ...(added.length ? { addTo: [{ position: 0, set: nums(added) }] } : {}),
          ...(removed.length ? { removeFrom: [{ position: 0, set: nums(removed) }] } : {}),
        },
      })
    }
    return out
  }

  #flags(view: View, m: MessageMeta): readonly string[] {
    const base = m.flags ?? []
    if (this.#rev2 || !view.isRecent(m.uid)) return base
    return [...base, '\\Recent']
  }

  #flagItems(view: View, m: MessageMeta, uid: boolean): FetchResponseItem[] {
    const items: FetchResponseItem[] = []
    if (uid) items.push({ item: 'UID', uid: m.uid })
    items.push({ item: 'FLAGS', flags: this.#flags(view, m) })
    if (this.#condstore && m.modseq !== undefined) items.push({ item: 'MODSEQ', modseq: m.modseq })
    if (m.modseq !== undefined) view.reported.set(m.uid, m.modseq)
    return items
  }

  #isSelected(view: MailView, mailbox: MailboxId): boolean {
    return this.#sel?.store === view && this.#view?.mailbox.id === mailbox
  }

  get #v(): View {
    return this.#view as View
  }

  // IDLE (RFC 2177)

  async #idleStart(cmd: Cmd<'IDLE'>): Promise<Reply> {
    const updates = this.#view ? await this.#sync(true) : []
    this.#idle = { tag: cmd.tag, started: performance.now() }
    this.#conn.submit({ type: 'mode', mode: 'idle' })
    this.#send([...updates, { type: 'continue', text: 'idling' }])
    // a beacon during the sync above came before IDLE could act on it
    if (this.#dirty) this.#idleWork = this.#idleWork.then(() => this.#idleUpdate())
    return null
  }

  async #idleUpdate(): Promise<void> {
    if (!this.#idle || this.#closed) return
    try {
      const updates = await this.#sync(true)
      if (updates.length && this.#idle) this.#send(updates)
      if (this.#view?.deleted) {
        this.#send([{ type: 'status', status: 'BYE', text: 'Selected mailbox was deleted' }])
        this.#conn.submit({ type: 'logout' })
        this.#closed = true
      }
    } catch (err) {
      this.#log.warn(`idle update failed: ${(err as Error).message}`)
    }
  }

  async #idleDone(): Promise<void> {
    await this.#idleWork
    const idle = this.#idle
    if (!idle) return
    this.#idle = null
    const updates = this.#view ? await this.#sync(true).catch(() => []) : []
    this.#send([...updates, tagged(idle.tag, 'OK', 'Idle completed')])
    this.#logIdle(idle, 'OK')
  }

  /** IDLE answers on DONE, outside #command: its one line per command is written here. */
  #logIdle(idle: { tag: string; started: number }, status: string): void {
    this.#log.info(`IDLE tag=${idle.tag} ${status} ms=${(performance.now() - idle.started).toFixed(1)}`)
  }

  async #idleGarbage(): Promise<void> {
    await this.#idleWork
    const idle = this.#idle as { tag: string; started: number }
    this.#idle = null
    this.#conn.submit({ type: 'mode', mode: 'command' })
    this.#send([tagged(idle.tag, 'BAD', 'Expected DONE')])
    this.#logIdle(idle, 'BAD')
  }

  // selected state (RFC 9051 §6.4)

  async #close(cmd: Cmd<'CLOSE' | 'UNSELECT'>): Promise<Reply> {
    const view = this.#v
    // RFC 4314 §4: CLOSE without `e` (or after a revocation) closes without expunging
    if (cmd.name === 'CLOSE' && !view.readOnly)
      await this.#vs.expunge(view.mailbox.id, null, this.#origin(), this.#conn.signal).catch(unlessRefused)
    this.#deselect()
    this.#state = 'authenticated'
    this.#conn.submit({ type: 'state', state: 'authenticated' })
    return { responses: [tagged(cmd.tag, 'OK', `${cmd.name} completed`)] }
  }

  #writable(): View {
    const view = this.#v
    if (view.readOnly) no('Mailbox is read-only', 'READ-ONLY' as ResponseCode['code'])
    return view
  }

  async #expunge(cmd: Cmd<'EXPUNGE'>): Promise<Reply> {
    const view = this.#writable()
    const set = cmd.uids ? sortedUidSet(resolveSet(cmd.uids, true, view, this.#saved, false)) : null
    if (set && !set.ranges.length) return { responses: [tagged(cmd.tag, 'OK', 'Expunge completed')] }
    const r = await this.#vs.expunge(view.mailbox.id, set, this.#origin(), this.#conn.signal)
    for (const uid of uidsOf(r.expunged)) if (view.has(uid)) view.expunged.add(uid)
    this.#dirty = true
    this.#contextDirty = true
    const out = this.#expunged(view, view.expunged)
    if (r.modseq !== null && r.modseq > view.highestModseq) view.highestModseq = r.modseq
    const code: ResponseCode | undefined =
      this.#qresync && r.modseq !== null ? { code: 'HIGHESTMODSEQ', modseq: r.modseq } : undefined
    out.push(tagged(cmd.tag, 'OK', 'Expunge completed', code))
    return { responses: out }
  }

  /** RFC 6855 §3: once UTF8=ACCEPT is enabled the search strings are UTF-8, so a CHARSET conflicts. */
  #checkSearchCharset(charset: string | null): void {
    if (charset !== null && this.#enabled.has('UTF8=ACCEPT')) bad('CHARSET is not allowed after ENABLE UTF8=ACCEPT')
    this.#checkCharset(charset)
  }

  #checkCharset(charset: string | null): void {
    if (charset !== null && !SEARCH_CHARSETS.includes(charset.toUpperCase() as never))
      throw new Failure('NO', 'Unsupported charset', { code: 'BADCHARSET', charsets: [...SEARCH_CHARSETS] })
  }

  /** The matching UIDs the client knows, ascending. */
  async #matches(keys: SearchKey): Promise<Uid[]> {
    const view = this.#v
    const query = compileSearch(keys, { view, saved: this.#saved })
    const set = await this.#vs.search(view.mailbox.id, query, this.#conn.signal)
    const out: Uid[] = []
    for (const [a, b] of set.ranges) {
      const [from, to] = view.span(a, b)
      for (let i = from; i < to; i++) out.push(view.uids[i] as Uid)
    }
    return out
  }

  async #maxModseq(uids: readonly Uid[]): Promise<Modseq | undefined> {
    if (!uids.length) return undefined
    let max = 0n
    for await (const page of this.#vs.fetchMeta(
      this.#v.mailbox.id,
      sortedUidSet(uids),
      ['modseq'],
      {},
      this.#conn.signal,
    ))
      for (const m of page) if (m.modseq !== undefined && m.modseq > max) max = m.modseq
    return max
  }

  async #search(cmd: Cmd<'SEARCH'>): Promise<Reply> {
    this.#checkSearchCharset(cmd.charset)
    const options = cmd.return
    const out: Response[] = []
    if (usesModseq(cmd.keys)) this.#enableCondstore(out)
    let uids: Uid[]
    try {
      uids = await this.#matches(cmd.keys)
    } catch (err) {
      if (options?.some((o) => o.option === 'SAVE')) this.#saved = []
      throw err
    }
    const modseq = usesModseq(cmd.keys) ? await this.#maxModseq(reportedOf(uids, options)) : undefined
    const numbers = cmd.uid ? uids : uids.map((u) => this.#v.uidToSeq(u) as number)
    if (options?.some((o) => o.option === 'UPDATE')) {
      if (this.#updates.size >= 10) no('Too many searches with UPDATE', 'LIMIT')
      this.#updates.set(cmd.tag, { uid: cmd.uid, keys: cmd.keys, results: new Set(uids) })
    }
    if (options === null && !this.#rev2) {
      out.push({ type: 'SEARCH', numbers, ...(modseq !== undefined && numbers.length ? { modseq } : {}) })
    } else {
      const data = this.#esearch(cmd.tag, cmd.uid, numbers, options ?? [], modseq, uids)
      if (data) out.push({ type: 'ESEARCH', data })
    }
    out.push(tagged(cmd.tag, 'OK', 'Search completed'))
    return { responses: out }
  }

  /** RFC 4731 ESEARCH (and RFC 5182 SAVE, RFC 9394 PARTIAL); null when SAVE is the only option. */
  #esearch(
    tag: string,
    uid: boolean,
    numbers: readonly number[],
    options: readonly SearchReturnOption[],
    modseq: Modseq | undefined,
    uids: readonly Uid[],
  ): EsearchData | null {
    const names = new Set(options.map((o) => o.option))
    if (names.has('SAVE')) this.#saved = [...uids]
    if (names.size === 1 && names.has('SAVE')) return null
    const shown = [...names].filter((n) => n !== 'SAVE' && n !== 'UPDATE' && n !== 'CONTEXT')
    const all = shown.length === 0 || names.has('ALL')
    const data: { -readonly [K in keyof EsearchData]: EsearchData[K] } = { tag, uid }
    const sorted = [...numbers].sort((a, b) => a - b)
    if (names.has('MIN') && sorted.length) data.min = sorted[0] as number
    if (names.has('MAX') && sorted.length) data.max = sorted.at(-1) as number
    if (names.has('COUNT')) data.count = numbers.length
    if (all && numbers.length) data.all = formatSet(sorted)
    const partial = options.find((o) => o.option === 'PARTIAL') as { range: readonly [number, number] } | undefined
    if (partial) {
      const picked = partialOf(numbers, partial.range)
      data.partial = { range: ordered(partial.range), set: formatSet([...picked].sort((a, b) => a - b)) }
    }
    if (modseq !== undefined && numbers.length) data.modseq = modseq
    return data
  }

  async #fetch(cmd: Cmd<'FETCH'>): Promise<Reply> {
    const { items, bodies } = distinctItems(cmd.items)
    if (bodies > MAX_BODY_ITEMS) bad(`At most ${MAX_BODY_ITEMS} body items per FETCH`)
    const view = this.#v
    const mailbox = view.mailbox.id
    let uids = resolveSet(cmd.set, cmd.uid, view, this.#saved, !cmd.uid)
    const changedSince = cmd.modifiers.changedSince
    if (cmd.modifiers.vanished && (!cmd.uid || !this.#qresync || changedSince === undefined))
      bad('VANISHED needs UID FETCH with CHANGEDSINCE and QRESYNC enabled')
    const out: Response[] = []
    if (changedSince !== undefined || items.some((i) => i.item === 'MODSEQ')) this.#enableCondstore(out)
    if (cmd.modifiers.vanished && changedSince !== undefined) {
      const gone = await this.#vanishedSince(mailbox, changedSince, cmd.set)
      if (gone.length) out.push({ type: 'VANISHED', earlier: true, uids: formatSet(gone) })
    }
    if (cmd.modifiers.partial) uids = partialOf(uids, cmd.modifiers.partial)
    const modseq = this.#condstore && (changedSince !== undefined || items.some((i) => i.item === 'MODSEQ'))
    const downgraded = this.#utf8 ? undefined : new Set<Uid>()
    const opts = { uid: cmd.uid, modseq, condstore: this.#condstore, downgraded }
    const seen = setsSeen(items) && !view.readOnly
    const fields = fetchFields(items, opts)
    if (seen && !fields.includes('flags')) fields.push('flags')
    if (!fields.includes('modseq')) fields.push('modseq')
    let marked = new Set<Uid>()
    if (seen && uids.length) {
      // RFC 4314 §4: without `s` the FETCH succeeds and \\Seen stays as it is
      const r = await this.#vs
        .store(mailbox, sortedUidSet(uids), { op: 'add', flags: ['\\Seen'] }, null, this.#origin(), this.#conn.signal)
        .catch(unlessRefused)
      marked = new Set(r ? uidsOf(r.modified) : [])
      if (marked.size) this.#dirty = true
      this.#contextDirty = true
    }
    let found = 0
    const turn = turnBudget(this.#s.pageSize, this.#s.stepBudgetMs)
    const pending: Response[] = out
    const metas = this.#vs.fetchMeta(
      mailbox,
      sortedUidSet(uids),
      fields,
      changedSince === undefined ? {} : { changedSince },
      this.#conn.signal,
    )
    const plan = planFetch(items)
    const getFlags = (x: MessageMeta) => this.#flags(view, x)
    const baseOpts = { ...opts, addFlags: false, flags: getFlags }
    const markedOpts = { ...opts, addFlags: true, flags: getFlags }
    for await (const batch of metas) {
      for (const m of batch) {
        const seq = view.uidToSeq(m.uid)
        if (seq === undefined) continue
        found++
        const isMarked = marked.size > 0 && marked.has(m.uid)
        const itemOpts = isMarked ? markedOpts : baseOpts
        const data = plan.hasBody
          ? await fetchResponse(this.#vs, m, items, itemOpts, this.#conn.signal, plan)
          : fetchMetaResponse(m, items, itemOpts, plan)
        // only where a change is pending: a FETCH 1:* FLAGS of 100k messages must not build a 100k map
        if (m.modseq !== undefined && (isMarked || view.changed.has(m.uid))) view.reported.set(m.uid, m.modseq)
        pending.push({ type: 'FETCH', seq, items: data })
      }
      if (pending.length && turn.due(pending.length)) {
        this.#send(pending.splice(0))
        // one page or one step budget per turn, so other sessions run between them (a synchronous store resolves at once)
        await new Promise((resolve) => setImmediate(resolve))
        turn.reset()
      }
    }
    // RFC 2180 §4.1.3, RFC 9051 §7.1: messages another session expunged are skipped; the FETCH still succeeds
    const missing = !cmd.uid && changedSince === undefined && found < uids.length
    const changed = downgraded?.size
      ? { code: 'DOWNGRADED' as const, uids: formatSet([...downgraded].sort((a, b) => a - b)) }
      : undefined
    out.push(
      missing
        ? tagged(cmd.tag, 'OK', 'Some messages were already expunged', { code: 'EXPUNGEISSUED' })
        : tagged(cmd.tag, 'OK', 'Fetch completed', changed),
    )
    return { responses: out }
  }

  /** UIDs expunged after `since` within `set` (RFC 7162 §3.2.6), from the change log. */
  async #vanishedSince(mailbox: MailboxId, since: Modseq, set: SequenceSet): Promise<Uid[]> {
    const ranges = set.type === 'set' ? set.ranges : []
    const inSet = (uid: Uid) =>
      ranges.some(([a, b]) => {
        const x = a === '*' ? 0xffff_ffff : a
        const y = b === '*' ? 0xffff_ffff : b
        return uid >= Math.min(x, y) && uid <= Math.max(x, y)
      })
    const out = new Set<Uid>()
    let cursor = since
    for (;;) {
      const r = await this.#vs.changesSince(cursor, 1000, this.#conn.signal)
      if (r.status === 'expired') return []
      for (const c of r.changes)
        if (c.type === 'expunge' && c.mailbox === mailbox)
          for (const uid of uidsOf(c.uids)) if (inSet(uid)) out.add(uid)
      const last = r.changes.at(-1)
      if (!r.more || !last) break
      cursor = last.modseq
    }
    return [...out].filter((u) => !this.#v.has(u) || this.#v.expunged.has(u)).sort((a, b) => a - b)
  }

  async #storeCmd(cmd: Cmd<'STORE'>): Promise<Reply> {
    const view = this.#writable()
    const uids = resolveSet(cmd.set, cmd.uid, view, this.#saved, !cmd.uid)
    const out: Response[] = []
    if (cmd.unchangedSince !== undefined) this.#enableCondstore(out)
    if (!uids.length) return { responses: [tagged(cmd.tag, 'OK', 'Store completed')] }
    const op = cmd.op === '+' ? 'add' : cmd.op === '-' ? 'remove' : 'replace'
    const set = sortedUidSet(uids)
    // Snapshot pre-STORE flags only when imapsieve is active so RFC 6785 §4.1 imap.changedflags reflects actual deltas
    const beforeFlags = this.#imapSieveRunner() ? new Map<Uid, readonly string[]>() : null
    if (beforeFlags) {
      for await (const page of this.#vs.fetchMeta(view.mailbox.id, set, ['flags'], {}, this.#conn.signal))
        for (const m of page) beforeFlags.set(m.uid, m.flags ?? [])
    }
    const r = await this.#vs.store(
      view.mailbox.id,
      set,
      { op, flags: cmd.flags as Flag[] },
      cmd.unchangedSince ?? null,
      this.#origin(),
      this.#conn.signal,
    )
    this.#dirty = true
    this.#contextDirty = true
    const failed = new Set(uidsOf(r.failed))
    const modified = new Set(uidsOf(r.modified))
    const changedByUid = beforeFlags ? new Map<Uid, readonly string[]>() : null
    const seenChanged = new Set<string>()
    const allChanged: string[] = []
    // the client knows the result of its own STORE: record the MODSEQs so the change log does not repeat them
    for await (const page of this.#vs.fetchMeta(view.mailbox.id, set, ['flags', 'modseq'], {}, this.#conn.signal)) {
      for (const m of page) {
        if (failed.has(m.uid)) continue
        if (beforeFlags && changedByUid && modified.has(m.uid)) {
          const delta = diffFlags(beforeFlags.get(m.uid) ?? [], m.flags ?? [])
          if (delta.length) {
            changedByUid.set(m.uid, delta)
            for (const f of delta) {
              const key = f.toLowerCase()
              if (!seenChanged.has(key)) {
                seenChanged.add(key)
                allChanged.push(f)
              }
            }
          }
        }
        const seq = view.uidToSeq(m.uid)
        if (seq === undefined) continue
        if (m.modseq !== undefined) view.reported.set(m.uid, m.modseq)
        // RFC 7162 §3.1.3: with CONDSTORE on, even .SILENT reports the new MODSEQ of changed messages
        if (cmd.silent && !(this.#condstore && modified.has(m.uid))) continue
        const items: FetchResponseItem[] = []
        if (cmd.uid || this.#qresync) items.push({ item: 'UID', uid: m.uid })
        if (!cmd.silent) items.push({ item: 'FLAGS', flags: this.#flags(view, m) })
        if (this.#condstore && m.modseq !== undefined) items.push({ item: 'MODSEQ', modseq: m.modseq })
        out.push({ type: 'FETCH', seq, items })
      }
    }
    if (changedByUid && changedByUid.size > 0)
      await this.#runImapSieve(this.#vs, view.mailbox, [...changedByUid.keys()], 'FLAG', allChanged, changedByUid)
    if (failed.size) {
      const nums = [...failed].map((u) => (cmd.uid ? u : (view.uidToSeq(u) as number))).sort((a, b) => a - b)
      out.push(tagged(cmd.tag, 'OK', 'Conditional store failed', { code: 'MODIFIED', set: formatSet(nums) }))
    } else out.push(tagged(cmd.tag, 'OK', 'Store completed'))
    return { responses: out }
  }

  async #runImapSieve(
    view: MailView,
    mailbox: MailboxInfo,
    uids: readonly Uid[],
    cause: ImapSieveCause,
    changedFlags?: readonly string[],
    changedFlagsByUid?: ReadonlyMap<Uid, readonly string[]>,
  ): Promise<ImapSieveOutcome | null> {
    if (!uids.length || !this.#identity) return null
    const runner = this.#imapSieveRunner()
    if (!runner) return null
    const user = this.#identity.username
    const email = user.includes('@') ? user : null
    try {
      const outcome = await runner.handle(
        {
          account: view.account,
          user,
          email,
          mailbox,
          uids,
          cause,
          isOwner: view.isOwner,
          store: view,
          ...(changedFlags ? { changedFlags } : {}),
          ...(changedFlagsByUid ? { changedFlagsByUid } : {}),
        },
        this.#conn.signal,
      )
      this.#dirty = true
      this.#contextDirty = true
      return outcome ?? null
    } catch (err) {
      this.#log.warn(`imapsieve ${cause} failed: ${(err as Error).message}`)
      return null
    }
  }

  #imapSieveRunner(): ImapSieveRunner | undefined {
    return typeof this.#deps.imapSieve === 'function' ? this.#deps.imapSieve() : this.#deps.imapSieve
  }

  async #copy(cmd: Cmd<'COPY' | 'MOVE'>): Promise<Reply> {
    const view = cmd.name === 'MOVE' ? this.#writable() : this.#v
    const uids = resolveSet(cmd.set, cmd.uid, view, this.#saved, !cmd.uid)
    const to = await this.#find(cmd.mailbox, 'TRYCREATE')
    refuseSnoozed(to.mb)
    if (!uids.length) return { responses: [tagged(cmd.tag, 'OK', `${cmd.name} completed`)] }
    const move = cmd.name === 'MOVE'
    const source = this.#vs
    const set = sortedUidSet(uids)
    // across accounts the target account copies the blobs; a move expunges here after the target commits
    const r =
      to.view === source
        ? await source.copy(view.mailbox.id, set, to.mb.id, move, this.#origin(), this.#conn.signal)
        : await to.view.copyFrom(source, view.mailbox.id, set, to.mb.id, move, this.#origin(), this.#conn.signal)
    this.#dirty = true
    this.#contextDirty = true
    const allFrom = r.mapping.map(([a]) => a)
    const dest = r.mapping.map(([, b]) => b)
    const outcome = await this.#runImapSieve(to.view, to.mb, dest, 'COPY')
    const pairs: [Uid, Uid][] = []
    for (const [src, dst] of r.mapping) {
      if (outcome?.expunged.has(dst)) continue
      pairs.push([src, outcome?.replaced.get(dst) ?? dst])
    }
    const out: Response[] = []
    const code: ResponseCode | undefined = pairs.length
      ? {
          code: 'COPYUID',
          uidValidity: r.uidValidity,
          from: formatList(pairs.map(([a]) => a)),
          to: formatList(pairs.map(([, b]) => b)),
        }
      : undefined
    if (move) {
      if (code) out.push({ type: 'status', status: 'OK', code, text: 'Moved UIDs' })
      for (const uid of allFrom) if (view.has(uid)) view.expunged.add(uid)
      out.push(...this.#expunged(view, view.expunged))
      out.push(tagged(cmd.tag, 'OK', 'Move completed'))
    } else out.push(tagged(cmd.tag, 'OK', 'Copy completed', code))
    return { responses: out }
  }

  /** One APPEND message's bytes as a committed blob; streamed literals were written while they arrived. */
  async #blob(
    m: AppendMessage,
    streamed: () => Promise<BlobWriteResult | { nul: true } | { error: unknown }> | undefined,
  ) {
    if (m.data.type === 'catenate') return this.#catenate(m.data.parts, streamed)
    const literal = m.data.literal
    if (literal.kind === 'streamed') {
      const r = await streamed()
      if (!r) return no('Message literal missing', 'SERVERBUG')
      if ('nul' in r) return bad('NUL in a non-binary literal; use literal8')
      if ('error' in r) throw r.error
      return r
    }
    if (!literal.bytes.length) no('Cannot save an empty message')
    const w = this.#st.blobWriter(this.#conn.signal)
    try {
      await w.write(literal.bytes)
      return await w.commit(this.#conn.signal)
    } catch (err) {
      await w.abort().catch(() => undefined)
      throw err
    }
  }

  /** RFC 6855 §4: without ENABLE UTF8=ACCEPT a message with 8-bit header text is refused. */
  async #appendBlob(
    m: AppendMessage,
    streamed: () => Promise<BlobWriteResult | { nul: true } | { error: unknown }> | undefined,
  ): Promise<BlobWriteResult> {
    const blob = await this.#blob(m, streamed)
    if (
      !this.#utf8 &&
      (await hasEightBitHeader(
        await this.#st.openPart({ blob: blob.id, start: 0, end: Math.min(blob.size, HEADER_SCAN) }, this.#conn.signal),
      ))
    )
      no('The message has 8-bit header text; ENABLE UTF8=ACCEPT first')
    return blob
  }

  /** RFC 4469 CATENATE: TEXT parts and IMAP URLs (RFC 5092) into one new blob. */
  async #catenate(
    parts: readonly CatenatePart[],
    streamed: () => Promise<BlobWriteResult | { nul: true } | { error: unknown }> | undefined,
  ): Promise<BlobWriteResult> {
    const w = this.#st.blobWriter(this.#conn.signal)
    try {
      let size = 0
      const writeChunk = async (chunk: Uint8Array) => {
        size += chunk.length
        if (size > this.#s.appendLimit) no('Message too large', 'TOOBIG')
        await w.write(chunk)
      }
      for (const part of parts) {
        if (part.kind === 'TEXT') {
          const literal = part.text as NonNullable<CatenatePart['text']>
          if (literal.kind === 'buffered') {
            await writeChunk(literal.bytes)
            continue
          }
          const blob = await this.#blob(
            { flags: [], internalDate: null, data: { type: 'literal', literal, utf8: false } },
            streamed,
          )
          if (size + blob.size > this.#s.appendLimit) no('Message too large', 'TOOBIG')
          for await (const chunk of await this.#st.openPart(
            { blob: blob.id, start: 0, end: blob.size },
            this.#conn.signal,
          ))
            await writeChunk(chunk)
          continue
        }
        const url = part.url as string
        const stream = await this.#urlPart(url).catch((err: unknown) => {
          if (err instanceof Failure || err instanceof StoreError)
            throw new Failure('NO', `Bad URL ${url}`, { code: 'BADURL', url })
          throw err
        })
        for await (const chunk of stream) await writeChunk(chunk)
      }
      return await w.commit(this.#conn.signal)
    } catch (err) {
      await w.abort().catch(() => undefined)
      throw err
    }
  }

  /** The bytes an IMAP URL names: `[imap://authority]/mailbox[;UIDVALIDITY=n]/;UID=n[/;SECTION=s][/;PARTIAL=o[.l]]`. */
  async #urlPart(url: string): Promise<ReadableStream<Uint8Array>> {
    const m =
      /^(?:imap:\/\/[^/]*)?(?:\/([^;/]*(?:\/[^;/]+)*)(?:;UIDVALIDITY=(\d+))?)?\/;UID=(\d+)(?:\/;SECTION=([^/;]*))?(?:\/;PARTIAL=(\d+)(?:\.(\d+))?)?$/i.exec(
        url,
      )
    if (!m) return no('Invalid URL')
    let name: string | null
    try {
      name =
        m[1] === undefined
          ? this.#view && (this.#sel?.prefix ?? '') + this.#view.mailbox.name
          : decodeURIComponent(m[1])
    } catch {
      return no('Invalid URL')
    }
    if (!name) return no('Relative URL without a selected mailbox')
    const { view, mb } = await this.#find(name)
    if (m[2] !== undefined && Number(m[2]) !== mb.uidValidity) no('UIDVALIDITY changed')
    const uid = Number(m[3])
    let meta: MessageMeta | undefined
    for await (const page of view.fetchMeta(mb.id, sortedUidSet([uid]), ['index', 'blob'], {}, this.#conn.signal))
      meta ??= page.find((x) => x.uid === uid)
    if (!meta?.index || !meta.blob) return no('No such message')
    const section = parseSection(m[4] ?? '')
    const range = section ? resolveSection(meta.index.root, section) : null
    if (!range) return no('No such section')
    const offset = m[5] === undefined ? 0 : Number(m[5])
    const start = Math.min(range.end, range.start + offset)
    const end = m[6] === undefined ? range.end : Math.min(range.end, start + Number(m[6]))
    return view.openPart({ blob: meta.blob, start, end }, this.#conn.signal)
  }

  #appendInput(m: AppendMessage, blob: BlobWriteResult): AppendInput {
    if (blob.size > this.#s.appendLimit) no('Message too large', 'TOOBIG')
    const date = m.internalDate === null ? this.#now() : Date.parse(m.internalDate)
    return { blob, flags: m.flags as Flag[], internalDate: date }
  }

  #now(): number {
    return (this.#deps.now ?? Date.now)()
  }

  async #append(cmd: Cmd<'APPEND'>): Promise<Reply> {
    const streamed = this.#streamed
    let next = 0
    const take = () => streamed[next++]
    const { view, mb } = await this.#find(cmd.mailbox, 'TRYCREATE')
    refuseSnoozed(mb)
    const inputs: AppendInput[] = []
    for (const m of cmd.messages) inputs.push(this.#appendInput(m, await this.#appendBlob(m, take)))
    const r = await view.append(mb.id, inputs, this.#origin(), this.#conn.signal)
    if (this.#isSelected(view, mb.id)) this.#dirty = true
    this.#contextDirty = true
    const outcome = await this.#runImapSieve(view, mb, r.uids, 'APPEND')
    const finalUids = mapSieveUids(r.uids, outcome)
    const code: ResponseCode | undefined = finalUids.length
      ? { code: 'APPENDUID', uidValidity: r.uidValidity, uids: formatList(finalUids) }
      : undefined
    return {
      responses: [tagged(cmd.tag, 'OK', 'Append completed', code)],
    }
  }

  async #replace(cmd: Cmd<'REPLACE'>): Promise<Reply> {
    const view = this.#writable()
    const target = cmd.target
    const old = cmd.uid
      ? target === '*'
        ? view.uids[view.exists - 1]
        : view.has(target)
          ? target
          : undefined
      : view.seqToUid(target === '*' ? view.exists : target)
    if (old === undefined) bad('Invalid messageset')
    const input = this.#appendInput(cmd.message, await this.#appendBlob(cmd.message, () => this.#streamed[0]))
    const { view: dest, mb } = await this.#find(cmd.mailbox, 'TRYCREATE')
    refuseSnoozed(mb)
    const out: Response[] = []
    let uidValidity: number
    let newUids: readonly Uid[]
    if (this.#isSelected(dest, mb.id)) {
      const r = await dest.replace(mb.id, old as Uid, input, this.#origin(), this.#conn.signal)
      uidValidity = mb.uidValidity
      newUids = [r.uid]
    } else {
      const r = await dest.append(mb.id, [input], this.#origin(), this.#conn.signal)
      await this.#vs.store(
        view.mailbox.id,
        sortedUidSet([old as Uid]),
        { op: 'add', flags: ['\\Deleted'] },
        null,
        this.#origin(),
        this.#conn.signal,
      )
      await this.#vs.expunge(view.mailbox.id, sortedUidSet([old as Uid]), this.#origin(), this.#conn.signal)
      uidValidity = r.uidValidity
      newUids = r.uids
    }
    this.#dirty = true
    this.#contextDirty = true
    const outcome = await this.#runImapSieve(dest, mb, newUids, 'APPEND')
    const finalUids = mapSieveUids(newUids, outcome)
    if (finalUids.length) {
      out.push({
        type: 'status',
        status: 'OK',
        code: { code: 'APPENDUID', uidValidity, uids: formatList(finalUids) },
        text: 'Replacement message saved',
      })
    }
    view.expunged.add(old as Uid)
    out.push(...this.#expunged(view, view.expunged))
    out.push(tagged(cmd.tag, 'OK', 'Replace completed'))
    return { responses: out }
  }

  async #sort(cmd: Cmd<'SORT'>): Promise<Reply> {
    this.#checkCharset(cmd.charset)
    const view = this.#v
    const query = compileSearch(cmd.keys, { view, saved: this.#saved })
    const keys = cmd.criteria.map((c) => ({ key: SORT_KEYS[c.key], reverse: c.reverse }))
    const sorted = await this.#vs.sort(view.mailbox.id, keys, query, this.#conn.signal)
    const uids = [...sorted].filter((u) => view.has(u))
    const numbers = cmd.uid ? uids : uids.map((u) => view.uidToSeq(u) as number)
    const out: Response[] = []
    const modseq = usesModseq(cmd.keys) ? await this.#maxModseq(uids) : undefined
    if (cmd.return?.some((o) => o.option === 'UPDATE'))
      out.push({
        type: 'status',
        status: 'OK',
        code: { code: 'NOUPDATE', tag: cmd.tag },
        text: 'SORT updates are not supported',
      })
    if (cmd.return === null)
      out.push({ type: 'SORT', numbers, ...(modseq !== undefined && numbers.length ? { modseq } : {}) })
    else {
      const data = this.#esearch(cmd.tag, cmd.uid, numbers, cmd.return, modseq, uids)
      if (data) {
        const names = new Set(cmd.return.map((o) => o.option))
        const all = names.size === 0 || names.has('ALL')
        const ordered: { -readonly [K in keyof EsearchData]: EsearchData[K] } = { ...data }
        if (names.has('MIN') && numbers.length) ordered.min = numbers[0] as number
        if (names.has('MAX') && numbers.length) ordered.max = numbers.at(-1) as number
        if (all && numbers.length) ordered.all = formatList(numbers)
        if (data.partial)
          ordered.partial = { range: data.partial.range, set: formatList(partialOf(numbers, data.partial.range)) }
        out.push({ type: 'ESEARCH', data: ordered })
      }
    }
    out.push(tagged(cmd.tag, 'OK', 'Sort completed'))
    return { responses: out }
  }

  async #thread(cmd: Cmd<'THREAD'>): Promise<Reply> {
    this.#checkCharset(cmd.charset)
    const algorithm = cmd.algorithm.toUpperCase()
    if (algorithm !== 'ORDEREDSUBJECT' && algorithm !== 'REFERENCES') bad('Unknown thread algorithm')
    const view = this.#v
    const query = compileSearch(cmd.keys, { view, saved: this.#saved })
    const tree = await this.#vs.thread(
      view.mailbox.id,
      algorithm as 'ORDEREDSUBJECT' | 'REFERENCES',
      query,
      this.#conn.signal,
    )
    type Node = { readonly uid: number | null; readonly children: readonly Node[] }
    type Copy = { readonly uid: number | null; readonly children: Copy[] }
    const copy = (n: Node): Copy => ({
      uid: n.uid === null ? null : cmd.uid ? n.uid : (view.uidToSeq(n.uid) ?? null),
      children: [],
    })
    // a work stack, not recursion: a reply chain is as deep as the mail that built it
    const threads = tree.map((root) => {
      const top = copy(root)
      const stack: [Node, Copy][] = [[root, top]]
      while (stack.length) {
        const [from, to] = stack.pop() as [Node, Copy]
        for (const child of from.children) {
          const c = copy(child)
          to.children.push(c)
          stack.push([child, c])
        }
      }
      return top
    })
    return { responses: [{ type: 'THREAD', threads }, tagged(cmd.tag, 'OK', 'Thread completed')] }
  }

  /**
   * RFC 9208 over the account holding the mailbox: a shared mailbox reports its owner's quota and limits, its
   * root named by the owner's prefix (`Other Users/alice`). GETQUOTAROOT needs `r` (DESIGN §6 imap.quotaroot).
   */
  async #quota(cmd: Cmd<'GETQUOTA' | 'GETQUOTAROOT' | 'SETQUOTA'>): Promise<Reply> {
    if (cmd.name === 'SETQUOTA') no('Quota is set by the administrator', 'NOPERM')
    const signal = this.#conn.signal
    let view: MailView
    let prefix: string
    let found: Found | null = null
    if (cmd.name === 'GETQUOTAROOT') {
      found = await this.#find(cmd.mailbox)
      ;({ view, prefix } = found)
      await view.status(found.mb.id, signal)
    } else {
      const account = await this.#quotaAccount(cmd.root)
      if (!account) return no('No such quota root', 'NONEXISTENT')
      ;({ view, prefix } = account)
    }
    const rootName = (name: string) =>
      prefix ? [prefix.slice(0, -DELIMITER.length), name].filter(Boolean).join(DELIMITER) : name
    const roots = await view.quota(signal)
    const principal = await this.#deps.directory?.principal(view.owner.id, signal)
    const limits: Record<string, number | null | undefined> = {
      STORAGE: principal?.quota?.storage,
      MESSAGE: principal?.quota?.messages,
      MAILBOX: principal?.quota?.mailboxes,
    }
    const out: Response[] = []
    // RFC 9208 §5.1: STORAGE is in units of 1024 octets; a resource without a limit is not listed
    const quota = (root: (typeof roots)[number]): Response => ({
      type: 'QUOTA',
      root: rootName(root.name),
      resources: [...root.resources].flatMap(([name, r]) => {
        const limit = r.limit ?? limits[name] ?? null
        if (limit === null) return []
        return [
          {
            name,
            usage: name === 'STORAGE' ? Math.ceil(r.usage / 1024) : r.usage,
            limit: name === 'STORAGE' ? Math.floor(limit / 1024) : limit,
          },
        ]
      }),
    })
    if (found) {
      out.push({ type: 'QUOTAROOT', mailbox: found.name, roots: roots.map((r) => rootName(r.name)) })
      for (const root of roots) out.push(quota(root))
    } else {
      const root = roots.find((r) => rootName(r.name) === (cmd as Cmd<'GETQUOTA'>).root)
      if (!root) no('No such quota root', 'NONEXISTENT')
      out.push(quota(root as (typeof roots)[number]))
    }
    out.push(tagged(cmd.tag, 'OK', `${cmd.name} completed`))
    return { responses: out }
  }

  /** The account a quota root names: the own one, or one whose prefix starts the root. */
  async #quotaAccount(root: string): Promise<{ view: MailView; prefix: string } | null> {
    for (const a of await this.#acc.others()) {
      const prefix = this.#acc.prefixOf(a)
      if (root !== prefix.slice(0, -DELIMITER.length) && !root.startsWith(prefix)) continue
      const view = await this.#acc.view(a.account)
      return view && { view, prefix }
    }
    return { view: this.#st, prefix: '' }
  }

  /**
   * RFC 4314 through the view: identifiers are logins, `$group` and `anyone` on the wire and principal ids
   * in the store. GETACL, LISTRIGHTS, SETACL and DELETEACL need `a`, checked by `getAcl` before the identifier is
   * looked at, so an unknown mailbox and an unknown identifier never answer differently for the wrong reason.
   */
  async #acl(cmd: Cmd<'GETACL' | 'SETACL' | 'DELETEACL' | 'LISTRIGHTS' | 'MYRIGHTS'>): Promise<Reply> {
    const signal = this.#conn.signal
    const sharing = this.#deps.sharing
    const { view, mb, name } = await this.#find(cmd.mailbox)
    const out: Response[] = []
    const all = imapRights(SUPPORTED_RIGHTS.mailbox)
    if (cmd.name === 'MYRIGHTS') {
      const rights = await view.myRights(mb.id, signal)
      if (!rights) no(NO_MAILBOX, 'NONEXISTENT')
      out.push({ type: 'MYRIGHTS', mailbox: name, rights: imapRights(rights) })
      out.push(tagged(cmd.tag, 'OK', 'Myrights completed'))
      return { responses: out }
    }
    const acl = await view.getAcl(mb.id, signal)
    if (cmd.name === 'GETACL') {
      // the owner holds every right and is never stored in the ACL; clients expect to see it
      const entries = [{ identifier: view.owner.name, rights: all }]
      for (const e of acl) {
        const identifier = await sharing.granteeName(e.identifier as Grantee, signal)
        if (identifier !== null) entries.push({ identifier, rights: imapRights(e.rights) })
      }
      out.push({ type: 'ACL', mailbox: name, entries })
      out.push(tagged(cmd.tag, 'OK', 'Getacl completed'))
      return { responses: out }
    }
    const identifier = (cmd as Cmd<'SETACL' | 'DELETEACL' | 'LISTRIGHTS'>).identifier
    const isOwner = identifier.toLowerCase() === view.owner.name.toLowerCase()
    if (cmd.name === 'LISTRIGHTS') {
      out.push({
        type: 'LISTRIGHTS',
        mailbox: name,
        identifier,
        required: isOwner ? all : '',
        optional: isOwner ? [] : [...LISTRIGHTS_OPTIONAL],
      })
      out.push(tagged(cmd.tag, 'OK', 'Listrights completed'))
      return { responses: out }
    }
    if (isOwner) no("The owner's rights cannot change", 'CANNOT')
    const grantee = await sharing.resolveGrantee(this.#acc.actor, identifier, signal)
    if (grantee === null) no('Not a share target', 'NOPERM')
    let rights: Rights | null = null
    if (cmd.name === 'SETACL') {
      const current = acl.find((e) => e.identifier === grantee)?.rights ?? ''
      rights = changeRights('mailbox', current, cmd.rights)
      if (rights === null) bad('Invalid rights')
    }
    await view.setAcl(mb.id, { identifier: grantee as Grantee, rights } as AclEntry, signal)
    out.push(tagged(cmd.tag, 'OK', `${cmd.name === 'SETACL' ? 'Setacl' : 'Deleteacl'} completed`))
    return { responses: out }
  }

  async #metadata(cmd: Cmd<'GETMETADATA' | 'SETMETADATA'>): Promise<Reply> {
    const found = cmd.mailbox && cmd.mailbox.name !== '' ? await this.#find(cmd.mailbox) : null
    const view = found?.view ?? this.#st
    const mailbox = found?.mb.id ?? null
    if (cmd.name === 'SETMETADATA') {
      if (cmd.entries.some((e) => isInternalMetadata(e.name)))
        no('Server-internal metadata cannot be modified', 'NOPERM')
      await this.#metadataRoom(view, mailbox, cmd.entries)
      await view.setMetadata(mailbox, cmd.entries, this.#conn.signal)
      return { responses: [tagged(cmd.tag, 'OK', 'Setmetadata completed')] }
    }
    const opts = {
      depth: cmd.options.depth ?? 0,
      ...(cmd.options.maxSize === undefined ? {} : { maxSize: cmd.options.maxSize }),
    }
    const all = hideKeys(await view.getMetadata(mailbox, cmd.entries, { depth: opts.depth }, this.#conn.signal))
    const fits = all.filter((e) => opts.maxSize === undefined || (e.value?.length ?? 0) <= opts.maxSize)
    const out: Response[] = []
    if (fits.length)
      out.push({
        type: 'METADATA',
        mailbox: found?.name ?? '',
        entries: fits.map((e) => ({ name: e.name, value: e.value })),
      })
    const longest = Math.max(0, ...all.filter((e) => !fits.includes(e)).map((e) => e.value?.length ?? 0))
    out.push(
      tagged(
        cmd.tag,
        'OK',
        'Getmetadata completed',
        longest ? { code: 'METADATA', problem: 'LONGENTRIES', value: longest } : undefined,
      ),
    )
    return { responses: out }
  }

  /**
   * RFC 5464 §4.3 limits: entries are outside the message quota, and a sharee with `l` writes its private ones into
   * the owner's account.
   */
  async #metadataRoom(
    view: MailView,
    mailbox: MailboxId | null,
    entries: readonly { readonly name: string; readonly value: Uint8Array | null }[],
  ): Promise<void> {
    let largest = 0
    for (const e of entries) largest = Math.max(largest, e.value?.length ?? 0)
    if (largest > METADATA_MAXSIZE)
      throw new Failure('NO', 'Metadata value too large', {
        code: 'METADATA',
        problem: 'MAXSIZE',
        value: METADATA_MAXSIZE,
      })
    const held = hideKeys(
      await view.getMetadata(mailbox, ['/private', '/shared'], { depth: 'infinity' }, this.#conn.signal),
    )
    const names = new Set(held.map((e) => e.name.toLowerCase()))
    for (const e of entries) {
      if (e.value === null) names.delete(e.name.toLowerCase())
      else names.add(e.name.toLowerCase())
    }
    if (names.size > METADATA_MAX_ENTRIES)
      throw new Failure('NO', 'Too many metadata entries', { code: 'METADATA', problem: 'TOOMANY' })
  }

  // URLAUTH (RFC 4467)

  #urlauthOn(): void {
    if (!this.#s.urlauth || this.#s.disabled.includes('URLAUTH')) bad('URLAUTH is not available')
  }

  async #genurlauth(cmd: Cmd<'GENURLAUTH'>): Promise<Reply> {
    this.#urlauthOn()
    const urls: string[] = []
    for (const { url, mechanism } of cmd.urls) {
      if (mechanism !== 'INTERNAL') bad(`Unknown URLAUTH mechanism ${mechanism}`)
      const parsed = parseUrlauth(url)
      if (!parsed || parsed.token !== null) bad('Invalid URLAUTH URL')
      if (parsed?.owner.toLowerCase() !== this.#identity?.username.toLowerCase())
        bad('The URL must name the logged-in user')
      const full = await generateUrlauth(this.#st, url, this.#conn.signal)
      if (!full) bad('No such mailbox in the URL')
      urls.push(full as string)
    }
    return { responses: [{ type: 'GENURLAUTH', urls }, tagged(cmd.tag, 'OK', 'Genurlauth completed')] }
  }

  async #urlfetch(cmd: Cmd<'URLFETCH'>): Promise<Reply> {
    this.#urlauthOn()
    if (cmd.urls.length > MAX_URLFETCH_URLS) bad(`At most ${MAX_URLFETCH_URLS} URLs per URLFETCH`)
    const me = this.#identity as AuthIdentity
    const results: Extract<Response, { type: 'URLFETCH' }>['results'][number][] = []
    for (const url of cmd.urls) {
      const found = await fetchUrlauth(
        url,
        { user: me.username, submit: false },
        (owner) => this.#openOwner(owner),
        this.#now(),
        this.#conn.signal,
      ).catch((err: unknown) => {
        this.#log.warn(`urlfetch failed: ${(err as Error).message}`)
        return null
      })
      results.push(found ? { url, ...found } : { url, data: null })
    }
    return { responses: [{ type: 'URLFETCH', results }, tagged(cmd.tag, 'OK', 'Urlfetch completed')] }
  }

  /**
   * The URL owner's account (RFC 4467 §7: the URL's token carries its owner's authority), opened through sharing as
   * that owner; owners are logins of the actor's tenant.
   */
  async #openOwner(owner: string): Promise<AccountStore | null> {
    const { sharing } = this.#deps
    const signal = this.#conn.signal
    const id = await sharing.resolveGrantee(this.#acc.actor, owner, signal)
    if (id === null || id === 'anyone') return null
    const actor = await sharing.actor(id, signal)
    return actor.account ? sharing.openMail(actor, actor.account, signal).catch(() => null) : null
  }

  async #resetkey(cmd: Cmd<'RESETKEY'>): Promise<Reply> {
    this.#urlauthOn()
    if (cmd.mechanisms.some((m) => m !== 'INTERNAL')) bad('Only the INTERNAL mechanism is supported')
    const found = cmd.mailbox ? await this.#find(cmd.mailbox) : null
    await resetUrlauthKeys(found?.view ?? this.#st, found?.mb.id ?? null, this.#conn.signal)
    return {
      responses: [
        found
          ? tagged(cmd.tag, 'OK', 'Key reset', { code: 'URLMECH', mechanisms: ['INTERNAL'] })
          : tagged(cmd.tag, 'OK', 'All keys removed'),
      ],
    }
  }

  /**
   * The mailboxes a MULTISEARCH source names (RFC 7377 §2), selectable ones only: `personal` and `inboxes` are the own
   * account's, the others reach every account the actor lists.
   */
  async #sourceMailboxes(sources: readonly SearchSource[]): Promise<Found[]> {
    const signal = this.#conn.signal
    const all: Found[] = []
    for (const { view, prefix, account } of await this.#acc.all()) {
      const subscribed = new Set(account ? [] : await view.subscriptions(signal))
      for (const mb of await view.mailboxes(signal))
        if (mb.selectable)
          all.push({
            view,
            prefix,
            mb: account || !subscribed.has(mb.name) ? mb : { ...mb, subscribed: true },
            name: prefix + mb.name,
          })
    }
    const out = new Map<string, Found>()
    const add = (f: Found | undefined) => {
      if (f) out.set(f.name, f)
    }
    const own = (f: Found) => f.view === this.#st
    for (const src of sources) {
      const names = (src.mailboxes ?? []).map((n) => normalName(n.name))
      const under = (f: Found, n: string) => f.name.startsWith(`${n}${DELIMITER}`)
      switch (src.filter) {
        case 'selected':
        case 'selected-delayed':
          add(all.find((f) => this.#isSelected(f.view, f.mb.id)))
          break
        case 'inboxes':
          add(all.find((f) => own(f) && f.name === 'INBOX'))
          break
        case 'personal':
          for (const f of all) if (own(f)) add(f)
          break
        case 'subscribed':
          for (const f of all) if (f.mb.subscribed) add(f)
          break
        case 'mailboxes':
          for (const f of all) if (names.includes(f.name)) add(f)
          break
        case 'subtree':
          for (const f of all) if (names.some((n) => f.name === n || under(f, n))) add(f)
          break
        case 'subtree-one':
          for (const f of all)
            if (names.some((n) => f.name === n || (under(f, n) && !f.name.slice(n.length + 1).includes(DELIMITER))))
              add(f)
          break
      }
    }
    return [...out.values()]
  }

  /** RFC 7377 ESEARCH: one search over several mailboxes, an ESEARCH (always by UID) per mailbox with matches. */
  async #multisearch(cmd: Cmd<'ESEARCH'>): Promise<Reply> {
    this.#checkSearchCharset(cmd.charset)
    const onlySelected = cmd.sources.every((x) => x.filter === 'selected' || x.filter === 'selected-delayed')
    const names = new Set(cmd.return.map((o) => o.option))
    if (names.has('SAVE') && !onlySelected) bad('SAVE needs the selected mailbox as the only source')
    if (names.has('UPDATE')) bad('UPDATE is not supported in MULTISEARCH')
    const mailboxes = await this.#sourceMailboxes(cmd.sources)
    if (mailboxes.length > MULTISEARCH_MAILBOXES) no(`At most ${MULTISEARCH_MAILBOXES} mailboxes per search`, 'LIMIT')
    const out: Response[] = []
    for (const { view, mb, name } of mailboxes) {
      const selected = this.#isSelected(view, mb.id) ? this.#view : null
      const query = compileSearch(cmd.keys, { view: selected, saved: selected ? this.#saved : null })
      // a listed mailbox the actor may not read has no results (RFC 7377 §2: sources are what the client may see)
      const set = await view.search(mb.id, query, this.#conn.signal).catch(unlessRefused)
      if (!set) continue
      const uids = selected ? [...uidsOf(set)].filter((u) => selected.has(u)) : [...uidsOf(set)]
      if (!uids.length && !names.has('COUNT')) continue
      const modseq = usesModseq(cmd.keys)
        ? await this.#maxModseqIn(view, mb.id, reportedOf(uids, cmd.return))
        : undefined
      const data = this.#esearch(cmd.tag, true, uids, cmd.return, modseq, uids)
      if (data) out.push({ type: 'ESEARCH', data: { ...data, mailbox: { name, uidValidity: mb.uidValidity } } })
    }
    out.push(tagged(cmd.tag, 'OK', 'Esearch completed'))
    return { responses: out }
  }

  async #maxModseqIn(view: MailView, mailbox: MailboxId, uids: readonly Uid[]): Promise<Modseq | undefined> {
    if (!uids.length) return undefined
    let max = 0n
    for await (const page of view.fetchMeta(mailbox, sortedUidSet(uids), ['modseq'], {}, this.#conn.signal))
      for (const m of page) if (m.modseq !== undefined && m.modseq > max) max = m.modseq
    return max
  }

  /** RFC 10022: batches of `size` UIDs from the highest down, each `high:low`; `range` picks batches by number. */
  #uidBatches(cmd: Cmd<'UIDBATCHES'>): Reply {
    if (cmd.size < 500) return no('Minimum batch size is 500', 'TOOFEW')
    if (cmd.range && cmd.range[0] > cmd.range[1]) bad('Invalid batch range')
    const view = this.#v
    const batches: [Uid, Uid][] = []
    const count = Math.ceil(view.exists / cmd.size)
    const [from, to] = cmd.range ? [cmd.range[0] - 1, Math.min(count, cmd.range[1])] : [0, count]
    for (let b = from; b < to; b++) {
      const hiIdx = view.exists - 1 - b * cmd.size
      const loIdx = Math.max(0, hiIdx - cmd.size + 1)
      batches.push([view.uids[hiIdx] as Uid, view.uids[loIdx] as Uid])
    }
    return { responses: [{ type: 'UIDBATCHES', tag: cmd.tag, batches }, tagged(cmd.tag, 'OK', 'UIDBATCHES completed')] }
  }
}

type NotifyGroup = NotifySpec['groups'][number]
type NotifyEvent = Exclude<NotifyGroup['events'], 'NONE'>[number]

/** One account NOTIFY follows: its change-log cursor and the names the actor knows there. */
interface NotifyAccount {
  readonly view: MailView
  readonly prefix: string
  cursor: Modseq
  /** Mailbox names as the account has them; the wire name adds `prefix`. */
  readonly names: Map<MailboxId, string>
  readonly subscribed: Set<string>
  readonly selectable: readonly MailboxId[]
  readonly unwatch: () => void
}

interface NotifyState {
  readonly spec: NotifySpec
  readonly accounts: NotifyAccount[]
  /** Responses waiting for the next notification point (a command may be running). */
  readonly pending: Response[]
}

const MESSAGE_EVENTS = new Set<NotifyEvent>(['MessageNew', 'MessageExpunge', 'FlagChange', 'AnnotationChange'])

/** Whether a group's mailbox filter (other than `selected`) names the mailbox (RFC 5465 §6.1). */
function notifyMatches(a: NotifyAccount, own: boolean, g: NotifyGroup, mailbox: MailboxId): boolean {
  const name = a.names.get(mailbox)
  if (name === undefined) return false
  const wire = a.prefix + name
  const src = g.mailboxes as SearchSource
  const listed = (src.mailboxes ?? []).map((m) => normalName(m.name))
  switch (src.filter) {
    case 'inboxes':
      return own && name === 'INBOX'
    case 'personal':
      return own
    case 'subscribed':
      return a.subscribed.has(name)
    case 'mailboxes':
      return listed.includes(wire)
    default:
      return listed.some((l) => wire === l || wire.startsWith(`${l}${DELIMITER}`))
  }
}

/** RFC 7377 §2.4: a bound on one ESEARCH. */
const MULTISEARCH_MAILBOXES = 1000

/** Each URL opens a blob stream that stays open until the response is written. */
const MAX_URLFETCH_URLS = 64

const SORT_KEYS = {
  ARRIVAL: 'arrival',
  CC: 'cc',
  DATE: 'date',
  FROM: 'from',
  SIZE: 'size',
  SUBJECT: 'subject',
  TO: 'to',
  DISPLAYFROM: 'displayFrom',
  DISPLAYTO: 'displayTo',
} as const

/** An IMAP URL section (`1.2`, `HEADER`, `1.TEXT`, `2.MIME`, ''); null when malformed. */
function parseSection(spec: string): Section | null {
  const m = /^((?:[1-9]\d*)(?:\.[1-9]\d*)*)?(?:\.?(HEADER|TEXT|MIME))?$/i.exec(spec)
  if (!m) return null
  const part = m[1] ? m[1].split('.').map(Number) : []
  const text = m[2]?.toUpperCase() as Section['text']
  if (text === 'MIME' && !part.length) return null
  return text ? { part, text } : { part }
}

const INTERNAL_METADATA_ROOT = '/private/vendor/haraka'

/** The largest metadata value, in octets; also the most a client must send to learn it. */
const METADATA_MAXSIZE = 64 * 1024

/** Metadata entries the actor may see on one mailbox, or on the server. */
const METADATA_MAX_ENTRIES = 256

/** Server-internal metadata (URLAUTH keys, JMAP identities/vacation, Sieve scripts) is never client-accessible. */
function isInternalMetadata(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === INTERNAL_METADATA_ROOT || lower.startsWith(`${INTERNAL_METADATA_ROOT}/`)
}

function hideKeys<T extends { readonly name: string }>(entries: readonly T[]): T[] {
  return entries.filter((e) => !isInternalMetadata(e.name))
}

/** A decision's text on one line (IMAP resp-text). */
function decisionText(d: Decision, fallback: string): string {
  const text = 'text' in d ? d.text : undefined
  if (text === undefined) return fallback
  return typeof text === 'string' ? text : text.join(' ')
}

/** A PARTIAL range as reported: low first (RFC 9394 §3). */
function ordered([a, b]: readonly [number, number]): [number, number] {
  return a <= b ? [a, b] : [b, a]
}

/** RFC 7162 §3.1.5: with only MIN and/or MAX, MODSEQ is that of the returned messages. */
function reportedOf(uids: readonly Uid[], options: readonly SearchReturnOption[] | null): readonly Uid[] {
  const names = new Set((options ?? []).map((o) => o.option))
  names.delete('SAVE')
  if (!names.size || [...names].some((n) => n !== 'MIN' && n !== 'MAX')) return uids
  const out: Uid[] = []
  if (names.has('MIN') && uids.length) out.push(uids[0] as Uid)
  if (names.has('MAX') && uids.length) out.push(uids.at(-1) as Uid)
  return out
}

/** A UID list in its own order, ranges where consecutive (COPYUID / APPENDUID keep source and destination aligned). */
function formatList(list: readonly number[]): string {
  const parts: string[] = []
  let i = 0
  while (i < list.length) {
    let j = i
    while (j + 1 < list.length && (list[j + 1] as number) === (list[j] as number) + 1) j++
    parts.push(j === i ? `${list[i]}` : `${list[i]}:${list[j]}`)
    i = j + 1
  }
  return parts.join(',')
}

/** RFC 9394 PARTIAL (FETCH, SEARCH, SORT): a 1-based range of the matches, negative from the end. */
function partialOf<T>(list: readonly T[], [x, y]: readonly [number, number]): T[] {
  const n = list.length
  const lo = x < 0 ? n + x + 1 : x
  const hi = y < 0 ? n + y + 1 : y
  return list.slice(Math.max(0, Math.min(lo, hi) - 1), Math.max(0, Math.max(lo, hi)))
}

function unionRanges(ranges: [number, number][]): { ranges: [number, number][] } {
  const sorted = ranges.toSorted((a, b) => a[0] - b[0])
  const out: [number, number][] = []
  for (const [a, b] of sorted) {
    const last = out.at(-1)
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return { ranges: out }
}

/** Symmetric flag difference (case-insensitive) for RFC 6785 §4.1 `imap.changedflags`. */
function diffFlags(before: readonly string[], after: readonly string[]): string[] {
  const bLower = new Set(before.map((f) => f.toLowerCase()))
  const aLower = new Set(after.map((f) => f.toLowerCase()))
  const changed: string[] = []
  for (const f of before) if (!aLower.has(f.toLowerCase())) changed.push(f)
  for (const f of after) if (!bLower.has(f.toLowerCase())) changed.push(f)
  return changed
}

/** Applies imapsieve in-place replacements and discards/moves to APPENDUID lists (RFC 6785 §4.1). */
function mapSieveUids(uids: readonly Uid[], outcome: ImapSieveOutcome | null): Uid[] {
  if (!outcome) return [...uids]
  const out: Uid[] = []
  for (const uid of uids) {
    if (outcome.expunged.has(uid)) continue
    out.push(outcome.replaced.get(uid) ?? uid)
  }
  return out
}

export type { FetchItem }
