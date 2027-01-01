import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { AccountId, Cancellable, KeyValueStore, Logger, OwnHost, SessionId, VideoProvider } from 'haraka/core'
import { publicBase, publishDiagnostic } from 'haraka/core'
import type { Locale } from 'haraka/i18n'
import { createMemoryKv, type MemoryKv } from 'haraka/ban'
import { addressList, type LookupAll } from 'haraka/core/public-net'
import type { SubmissionFilter } from 'haraka/core/submission'
import type { QueueStore } from 'haraka/queue'
import type { DkimKeyStore } from 'haraka/outbound'
import {
  type AccessibleAccount,
  type AccountSharingSettings,
  type Actor,
  type PrincipalResolver,
  type SharingPrincipal,
  type SharingService,
  StoreError,
  type StoreService,
} from '#store'
import {
  createGroupwareParser,
  type GroupwareService,
  type GroupwareStore,
  type RecurrenceExpander,
  recurrenceExpander,
} from '#groupware'
import { JmapAccount } from './account.ts'
import { DELEGATION_CAPABILITY, delegationMethods } from './delegation.ts'
import { type DirectoryBookSource, directoryBooks } from './directory-book.ts'
import { AVAILABILITY_CAPABILITY, MAX_AVAILABILITY_DAYS, principalMethods } from './principals.ts'
import { shareNotificationMethods, shareNotificationStates } from './share-notification.ts'
import { JMAP_SHARING_CAPABILITIES, jmapPrincipalId } from './sharing.ts'
import { principalIdOf, standaloneSharing } from './standalone.ts'
import type { Authenticator, JmapClient } from './auth.ts'
import { blobBytes, blobMethods, resolveBlob, storeUpload, UploadTooLarge } from './blob.ts'
import { fileNodeAccountCapability, fileNodeMethods, sessionFileCapabilities, WRITE_PATH } from './files/index.ts'
import { type WriteTarget, writeContent } from './files/write.ts'
import { downloadHeaders, evaluateConditions, type FileNodeId, ifRangeAllows, parseRange, rangeHeaders } from '#files'
import { dispatch, type MethodContext, type MethodSpec, parseRequest } from './dispatch.ts'
import { MethodError, type MethodErrorType, RequestError } from './errors.ts'
import { emailMethods } from './mail/email.ts'
import { emailSetMethods } from './mail/email-set.ts'
import { identityMethods } from './mail/identity.ts'
import { mailboxMethods } from './mail/mailbox.ts'
import { mdnMethods } from './mail/mdn.ts'
import { COLLATIONS, queryMethods } from './mail/query.ts'
import { defaultRoute, MAX_DELAYED_SEND, type SubmissionRoute, submissionMethods } from './mail/submission.ts'
import { snippetMethods, threadMethods } from './mail/thread.ts'
import { nextWake, SNOOZE_CAPABILITY, snoozeAccountCapability } from './mail/snooze.ts'
import { SnoozeWaker } from './mail/snooze-waker.ts'
import { vacationMethods } from './mail/vacation.ts'
import type { ImageProxy } from '../webmail/image-proxy.ts'
import { WEBMAIL_CAPABILITY, webmailMethods } from './webmail.ts'
import { MASKED_EMAIL_CAPABILITY, maskedEmailMethods, maskedOf } from './masked.ts'
import type { EventVideo } from './calendars/video.ts'
import { ownerDomain } from '../booking/registry.ts'
import { BOOKING_CAPABILITY, type BookingMethodOptions, bookingMethods } from './booking.ts'
import { FILES_SERVICE, type MaskedEmailStore } from '#auth'
import type { TrustedAuthserv } from '../auth-results.ts'
import {
  CAP,
  type CoreLimits,
  DEFAULT_LIMITS,
  type JmapPrincipal,
  type JmapResponse,
  type SessionObject,
} from './protocol.ts'
import { type Changed, PushHub, type TypeState, viewKey } from './push/hub.ts'
import { toBase64url } from './push/base64url.ts'
import { WebPush } from './push/subscription.ts'
import type { VapidKeys } from './push/vapid.ts'
import { CloseCode, upgradeWebSocket } from './push/websocket.ts'
import { CalendarAlerts, type Due, type WatchOptions } from './calendars/alerts.ts'
import type { CalendarAlert } from '#groupware'
import { Groupware, type SchedulingSender } from './calendars/gw.ts'
import { type NotificationInput, recordCalendarEventNotification } from './calendars/notification.ts'
import {
  CALENDAR_CAPABILITIES,
  type CalendarLimits,
  calendarMethods,
  calendarsAccountCapability,
  DEFAULT_CALENDAR_LIMITS,
} from './calendars/index.ts'
import { contactMethods, migrateMetadataContacts } from './contacts.ts'
import { quotaMethods } from './quota.ts'
import {
  JMAP_SIEVE_CAPABILITY,
  metadataScriptStore,
  type ScriptStore,
  type SieveMethodContext,
  sieveCapabilities,
  refuseSnoozedFileinto,
  sieveMethods,
} from '#sieve'
import type { AccountResolver } from './standard.ts'

export interface JmapServerOptions {
  readonly store: StoreService
  readonly authenticate: Authenticator
  readonly log: Logger
  /** The outbound queue for EmailSubmission; read on each submission so a late-starting queue is picked up. */
  readonly queue?: () => QueueStore | undefined
  /** The MTA's body filters (the `smtp` service's), run on each submission before it is queued. */
  readonly filter?: () => SubmissionFilter | undefined
  /** The keys each submission and MDN is DKIM-signed with for its From domain, after the body filters. */
  readonly dkimKeys?: () => DkimKeyStore | undefined
  readonly route?: SubmissionRoute
  readonly limits?: Partial<CoreLimits>
  /** Absolute base URL for the session's URLs on a Host that is not `ownHost`; default: each request's origin. */
  readonly publicUrl?: string
  /** The server's own host names: a request on one gets session URLs on its own origin (`publicBase`). */
  readonly ownHost?: OwnHost
  readonly hostname?: string
  readonly maxPingSeconds?: number
  /** How often an RFC 8887 WebSocket is pinged; a peer that has not answered the previous ping is dropped. */
  readonly webSocketPingMs?: number
  /** `haraka-suite/auth`'s credential changes: an open push channel re-checks its credentials at once. */
  readonly credentialEvents?: { subscribe(listener: (principal: string) => void): () => void }
  /** How often an open push channel re-checks its credentials (a change in another process); default 60 s. */
  readonly recheckMs?: number
  /** Accounts unused this long, with no push channel, are dropped from memory; default 10 minutes. */
  readonly accountIdleMs?: number
  /** RFC 8292 VAPID key pair for Web Push (advertised per RFC 9749). */
  readonly vapid?: VapidKeys & { readonly subject: string }
  /** PushSubscription lifetime cap; default 7 days. */
  readonly maxSubscriptionAgeMs?: number
  /**
   * The install's shared store: each calendar alert pushed is recorded in it for a day, so a restart or another node
   * does not send it again. One of this process's own without it.
   */
  readonly kv?: () => KeyValueStore | undefined
  /** Calendar alerts that triggered while the server was down are pushed up to this long after; default 10 minutes. */
  readonly alertCatchUpMs?: number
  /** A user's alert watch waits up to this long before its first read, so a restart does not read every account at once; default 30 s. */
  readonly alertStartJitterMs?: number
  /** Allow `http:` push endpoints (tests, private push services). */
  readonly allowHttpPush?: boolean
  /** Seam for Web Push HTTP calls. */
  readonly pushFetch?: typeof fetch
  /** CIDRs a push endpoint may resolve to although not public (`jmap.ini [push] allow`); others must be public. */
  readonly pushAllow?: readonly string[]
  /** Seam for resolving push endpoint host names; default `dns.lookup`. */
  readonly pushLookup?: LookupAll
  /** Sieve scripts for RFC 9661 (s-sieve's store); default: scripts in account metadata, as s-sieve's delivery reads them. */
  readonly sieveScripts?: ScriptStore
  /** Calendars and contacts; without it JMAP Contacts and Calendars are not offered. */
  readonly groupware?: GroupwareService
  /** The recurrence expander for the groupware parser and JMAP Calendars. */
  readonly expander?: RecurrenceExpander
  /** The scheduling service for `sendSchedulingMessages`; without it scheduling changes are refused. */
  readonly schedule?: SchedulingSender
  /** JMAP Calendars (`jmap.ini [calendars] enabled`); needs `groupware`. Default on. */
  readonly calendars?: boolean
  /** draft-35 §1.5.1 account limits; default `DEFAULT_CALENDAR_LIMITS`. */
  readonly calendarLimits?: Partial<CalendarLimits>
  /**
   * The access layer (docs/reference/sharing.md §3): every account, the user's own included, opens through it. A
   * mail-only server may leave it out: it then makes a standalone one whose directory is the authenticated users
   * (`standaloneSharing`). Required with `groupware`.
   */
  readonly sharing?: SharingService
  /** The directory for Principal/get and /query (RFC 9670); required with `sharing`. */
  readonly principals?: PrincipalResolver
  /** The company directory as a read-only address book in each user's own account. */
  readonly directoryBook?: DirectoryBookSource
  /** `store.ini [sharing] users_may_share_with_anyone`: the `anyone` principal's `mayShareWith`. */
  readonly shareWithAnyone?: boolean
  readonly now?: () => number
  /** JMAP FileNode (`jmap.ini [files] enabled`); needs a `sharing` service that opens files. Without it files are not offered. */
  readonly files?: JmapFilesOptions
  /** The webmail's remote-image proxy, for `ImageProxy/sign`; read on each call, as the webmail may start later. */
  readonly imageProxy?: () => ImageProxy | undefined
  /**
   * The language a user's pages and mail use until they choose one (their domain's, else the server's): the session's
   * `defaultLanguage`, per user. Without it the session names none.
   */
  readonly defaultLanguage?: (principal: JmapPrincipal, signal?: Cancellable) => Promise<string>
  /** The language of a user's calendar alert notifications: their setting, else their default. Without it `en`. */
  readonly alertLanguage?: (principal: JmapPrincipal, signal?: Cancellable) => Promise<Locale>
  /** Whose Authentication-Results a reader trusts; default this server as `hostname`. */
  readonly authserv?: TrustedAuthserv
  /** The directory's masked addresses; read on each call, as the directory may start later. */
  readonly masked?: () => MaskedEmailStore | undefined
  /**
   * Public booking pages (`BookingPage`); need JMAP Calendars. `publicUrl`: the origin whose scheme and port the page
   * links take, default the session's `<base>`; their host is the user's mail domain.
   * `video`: the video call provider (`videoProviderRef`), read per session so the webmail knows whether to offer it.
   */
  readonly booking?: Pick<BookingMethodOptions, 'registry' | 'allowed' | 'videoPages'> & {
    readonly publicUrl?: string
    readonly video?: () => VideoProvider | undefined
    /** Video calls on ordinary events (`harakamail.com:video`); the session tells the webmail whether they are on. */
    readonly meetings?: EventVideo
  }
}

export interface JmapFilesOptions {
  /** `files.ini [limits] max_file_size`. */
  readonly maxFileSize: number
  /** `jmap.ini [files] max_pending_upload`: octets an account holds in uploads no file references yet. */
  readonly maxPendingUpload: number
  /** Whether the owner's domain offers files (`DomainInfo.files !== false`). */
  readonly allowed?: (owner: JmapPrincipal, signal?: Cancellable) => Promise<boolean>
}

/** How long a user's account list is trusted when no access change was announced (group memberships). */
const ACCOUNTS_TTL_MS = 10_000
const MAX_PUSH_CHANNELS_PER_USER = 16
const MAX_WS_PUSH_STATES = 256
const ALERT_CATCH_UP_MS = 600_000
const ALERT_START_JITTER_MS = 30_000
/** Longer than the catch-up window, so a restart sees what an earlier run pushed. */
const ALERT_CLAIM_SECONDS = 86_400
/** RFC 6455 §5.5.2 heartbeat: a peer gone without a FIN would otherwise hold its push slot until TCP gives up. */
const WS_PING_MS = 60_000

function safeDecode(s: string): string | null {
  try {
    return decodeURIComponent(s)
  } catch {
    return null
  }
}

/** One authenticated user: its sharing actor and the accounts it reaches, refreshed by `watchAccess`. */
interface UserState {
  readonly actor: Actor
  accounts: readonly AccessibleAccount[] | null
  at: number
  generation: number
  lastUsed: number
  readonly onAccess: Set<() => void>
  stop: () => void
}

/** A directory principal as a JMAP user (the owner of a shared account). */
export const jmapUserOf = (p: SharingPrincipal): JmapPrincipal => ({
  username: p.name,
  accountId: p.account as AccountId,
  principalId: p.id,
  name: p.displayName ?? p.name,
  emails: p.emails,
})

export const PATHS = {
  wellKnown: '/.well-known/jmap',
  session: '/jmap/session',
  api: '/jmap/api',
  upload: '/jmap/upload',
  download: '/jmap/download',
  eventSource: '/jmap/eventsource',
  ws: '/jmap/ws',
  filesWrite: WRITE_PATH,
} as const

const JSON_TYPE = 'application/json; charset=utf-8'

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, POST, PUT, OPTIONS',
  'access-control-allow-headers':
    'Authorization, Content-Type, Accept, Last-Event-ID, Range, If-Range, If-Match, If-None-Match, Repr-Digest, Want-Repr-Digest',
  'access-control-max-age': '86400',
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': JSON_TYPE, 'cache-control': 'no-cache, no-store', ...CORS, ...headers },
  })

/** RFC 7807 problem details, the RFC 8620 §3.6.1 request-level error format. */
const problem = (status: number, type: string, detail: string, extra: Record<string, unknown> = {}) =>
  new Response(JSON.stringify({ type, status, detail, ...extra }), {
    status,
    headers: { 'content-type': 'application/problem+json', ...CORS },
  })

const unauthorized = () =>
  new Response(JSON.stringify({ type: 'about:blank', status: 401, detail: 'authentication required' }), {
    status: 401,
    headers: { 'content-type': 'application/problem+json', 'www-authenticate': 'Basic realm="jmap", Bearer', ...CORS },
  })

async function readBody(request: Request, limit: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length
    if (size > limit) return null
    chunks.push(chunk)
  }
  return new Uint8Array(Buffer.concat(chunks))
}

const sameAccounts = (a: readonly AccountId[], b: readonly AccountId[]) =>
  a.length === b.length && a.every((id) => b.includes(id))

/** Takes one of `limit` slots for `key`; null when all are taken. */
function acquire(counts: Map<string, number>, key: string, limit: number): (() => void) | null {
  const n = counts.get(key) ?? 0
  if (n >= limit) return null
  counts.set(key, n + 1)
  return () => {
    const left = (counts.get(key) as number) - 1
    if (left) counts.set(key, left)
    else counts.delete(key)
  }
}

export interface JmapServer {
  readonly methods: ReadonlyMap<string, MethodSpec>
  readonly capabilities: ReadonlySet<string>
  /** Every HTTP route under the JMAP prefixes. */
  handle(request: Request, signal?: Cancellable, client?: JmapClient): Promise<Response>
  /**
   * Runs a Request object for `principal` in process, as POST /jmap/api does: the same methods, limits, access checks,
   * state and push (the MCP tools use it). Throws the RequestError of a malformed request or a full slot.
   * `limited: false` takes no slot of the principal's `maxConcurrentRequests`: for what the server asks on its own
   * while answering that principal's other request, which would otherwise fail when the client has every slot busy.
   */
  call(
    principal: JmapPrincipal,
    request: unknown,
    signal?: Cancellable,
    options?: { readonly limited?: boolean },
  ): Promise<JmapResponse>
  /** The RFC 8620 session object for `principal`, as GET /jmap/session answers it (URLs from `publicUrl`). */
  session(principal: JmapPrincipal, signal?: Cancellable): Promise<SessionObject>
  /** RFC 8887: the `upgrade` event of a node:http server for `/jmap/ws`. */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, client?: JmapClient): Promise<void>
  /**
   * Starts Web Push for the users with a live PushSubscription (mail, and calendar alerts), after a restart: a
   * user's own account is opened and kept only when it has one.
   */
  resumePush(users: Iterable<JmapPrincipal>): Promise<void>
  /**
   * Reads the users' snoozed mail after a restart, or to catch up with another process: what is already due wakes at
   * once, and a timer wakes the rest. An account is opened only for mail that wakes.
   */
  resumeSnooze(users: Iterable<JmapPrincipal>): Promise<void>
  /** Wakes the snoozed mail that is due now, for the users this process knows. */
  wakeSnoozed(): Promise<void>
  /** Open accounts and live push channels. */
  stats(): { accounts: number; channels: number }
  /** Records a draft-35 §7 CalendarEventNotification for `principal`'s account (an applied iTIP message). */
  calendarNotification(principal: JmapPrincipal, n: NotificationInput): Promise<string>
  close(): Promise<void>
}

export function createJmapServer(opts: JmapServerOptions): JmapServer {
  // `maxSizeUpload` bounds a streamed upload; what a request holds in memory has its own bound
  const maxSizeBlob = opts.limits?.maxSizeBlob ?? opts.limits?.maxSizeUpload ?? DEFAULT_LIMITS.maxSizeBlob
  const limits: CoreLimits = {
    ...DEFAULT_LIMITS,
    ...opts.limits,
    maxSizeBlob,
    maxSizeUpload: opts.files
      ? Math.max(maxSizeBlob, opts.files.maxFileSize)
      : (opts.limits?.maxSizeUpload ?? DEFAULT_LIMITS.maxSizeUpload),
  }
  const filesOn = opts.files !== undefined
  const now = opts.now ?? Date.now
  /** Open accounts by `viewKey(user, account)`: each user sees an account through its own sharing views. */
  const accounts = new Map<string, JmapAccount>()
  const opening = new Map<string, Promise<JmapAccount>>()
  const lookingForMail = new Map<string, Promise<void>>()
  /** The access generation and read/unread mode a shared account's mail view was opened with. */
  const mailOpened = new WeakMap<JmapAccount, { generation: number; seen: AccountSharingSettings['seen'] }>()
  const inFlight = new Map<string, number>()
  const uploadsInFlight = new Map<string, number>()
  const pushInFlight = new Map<string, number>()
  const channels = new Set<() => void>()
  let closed = false
  // calendar and address-book ACLs live in the groupware store's own sharing rows: those need the real service
  if (opts.sharing ? !opts.principals : opts.groupware)
    throw new Error('createJmapServer: groupware needs sharing, and sharing needs principals')
  const standalone = opts.sharing ? null : standaloneSharing(opts.store)
  const sharing = opts.sharing ?? (standalone as NonNullable<typeof standalone>).sharing
  const principals = opts.principals ?? (standalone as NonNullable<typeof standalone>).principals
  const masked = opts.masked ?? (() => undefined)
  const hub = new PushHub(
    (user, id) => openAccount(user, id),
    opts.log,
    20,
    async (account) => ({ ...(await shareNotificationStates(account, sharing)), ...(await maskedStates(account)) }),
    (account, changed) => {
      const found = maskedOf(masked(), account)
      return found?.store.watch?.(found.principal, changed) ?? (() => {})
    },
  )
  /** MaskedEmail's state, and Identity's as `Identity/get` gives it with the masked addresses' identities. */
  async function maskedStates(account: JmapAccount): Promise<TypeState> {
    const found = maskedOf(masked(), account)
    const state = found ? await found.store.state(found.principal) : '0'
    if (state === '0') return {}
    return { MaskedEmail: state, Identity: `${await account.typeState('Identity')}.${state}` }
  }
  let directoryBookOver: ReturnType<typeof directoryBooks> | undefined
  /** One directory book cache for the server, made on first use: the groupware parser exists by then. */
  const directoryBookOf = () => {
    directoryBookOver ??= directoryBooks(
      opts.directoryBook as DirectoryBookSource,
      (groupware as Groupware).parser,
      now,
    )
    return directoryBookOver
  }
  const groupware: Groupware | null = opts.groupware
    ? new Groupware({
        service: opts.groupware,
        parser: createGroupwareParser(opts.expander ? { expander: opts.expander } : {}),
        ...(opts.expander ? { expander: opts.expander } : {}),
        log: opts.log,
        calendars: opts.calendars ?? true,
        ...(opts.schedule ? { schedule: opts.schedule } : {}),
        onOpen: async (account, store, signal) => {
          await migrateMetadataContacts(account, store, groupware as Groupware, signal)
        },
        ...(opts.directoryBook && {
          overlay: (account: JmapAccount, store: GroupwareStore): GroupwareStore =>
            directoryBookOf()(store, account.access?.actor.tenant ?? null),
        }),
      })
    : null
  const calendarsOn = groupware?.calendars === true
  const bookingOn = calendarsOn && opts.booking !== undefined
  const alerts = groupware && calendarsOn ? new CalendarAlerts(groupware, now) : null
  let ownClaims: MemoryKv | undefined
  const claims = (): KeyValueStore => {
    const shared = opts.kv?.()
    if (shared) return shared
    ownClaims ??= createMemoryKv({ now, monotonic: () => performance.now() })
    return ownClaims
  }
  /** A user's own fixed share of the jitter: restarts spread the same way, and nothing here needs a random source. */
  const startDelay = (username: string) => {
    const jitter = opts.alertStartJitterMs ?? ALERT_START_JITTER_MS
    return jitter > 0 ? createHash('sha256').update(username).digest().readUInt32BE(0) % jitter : 0
  }
  const webPush = new WebPush({
    subscribe: (user, send) => subscribeUser(user, null, send),
    log: opts.log,
    ...(opts.vapid ? { vapid: opts.vapid } : {}),
    maxAgeMs: opts.maxSubscriptionAgeMs ?? 7 * 86_400_000,
    allowHttp: opts.allowHttpPush ?? false,
    now,
    ...(opts.alertLanguage ? { language: opts.alertLanguage } : {}),
    ...(opts.pushFetch ? { fetch: opts.pushFetch } : {}),
    ...(opts.pushAllow?.length ? { allow: addressList(opts.pushAllow) } : {}),
    ...(opts.pushLookup ? { lookup: opts.pushLookup } : {}),
    ...(alerts
      ? {
          alerts: {
            watch: (user, emit) =>
              watchAlerts(alerts, user, emit, opts.log, {
                catchUpMs: opts.alertCatchUpMs ?? ALERT_CATCH_UP_MS,
                delayMs: startDelay(user.username),
              }),
            claim: async (key) => (await claims().incr(key, 1, ALERT_CLAIM_SECONDS)) === 1,
          },
        }
      : {}),
  })
  const calendarLimits: CalendarLimits = { ...DEFAULT_CALENDAR_LIMITS, ...opts.calendarLimits }

  const users = new Map<string, Promise<UserState>>()
  /** Whether the owner's domain offers files, per account the user may list (filled with the account list). */
  const filesAllowed = new WeakMap<AccessibleAccount, boolean>()

  /** The user's sharing actor, watching its access channel (grants to it, its groups, anyone) from the first use. */
  function userState(principal: JmapPrincipal, signal?: Cancellable): Promise<UserState> {
    let pending = users.get(principal.username)
    if (!pending) {
      pending = (async () => {
        standalone?.register(principal)
        const actor = await sharing.actor(principalIdOf(principal), signal)
        const state: UserState = {
          actor,
          accounts: null,
          at: 0,
          generation: 0,
          lastUsed: now(),
          onAccess: new Set(),
          stop: () => {},
        }
        state.stop = sharing.watchAccess(actor, () => accessChanged(state))
        return state
      })()
      users.set(principal.username, pending)
      pending.catch(() => users.delete(principal.username))
    }
    return pending
  }

  function accessChanged(state: UserState) {
    state.accounts = null
    state.generation++
    for (const f of state.onAccess) f()
  }

  /** `SharingService.accounts` for the user: its own account first, then every account it knows something in. */
  async function accessible(principal: JmapPrincipal, signal?: Cancellable): Promise<readonly AccessibleAccount[]> {
    const state = await userState(principal, signal)
    state.lastUsed = now()
    if (state.accounts && now() - state.at < ACCOUNTS_TTL_MS) return state.accounts
    const generation = state.generation
    const list = await sharing.accounts(state.actor, signal)
    for (const a of list)
      filesAllowed.set(
        a,
        filesOn &&
          ((await opts.files?.allowed?.(a.namespace === 'personal' ? principal : jmapUserOf(a.owner), signal)) ?? true),
      )
    if (generation === state.generation) {
      state.accounts = list
      state.at = now()
    }
    return list
  }

  const idleMs = opts.accountIdleMs ?? 600_000
  function drop(key: string, account: JmapAccount) {
    accounts.delete(key)
    if (account.hasMail)
      account.store.close().catch((err) => opts.log.warn(`closing idle account ${account.id} failed`, err as Error))
  }
  function evictIdle() {
    const before = now() - idleMs
    // an account holding uploads that no file references yet stays, so a client may take its time (RFC 8620 §6.1)
    for (const [key, account] of accounts)
      if (account.lastUsed < before && !hub.watching(key) && account.pendingUploadBytes() === 0) drop(key, account)
    for (const [name, pending] of users)
      void pending.then(
        (u) => {
          if (u.lastUsed < before && !u.onAccess.size && users.get(name) === pending) {
            users.delete(name)
            u.stop()
          }
        },
        () => {},
      )
  }
  // a sweep per request would cost every request a walk of every open account and user
  const evictTimer = setInterval(evictIdle, Math.max(idleMs / 4, 10))
  evictTimer.unref()

  /**
   * The user's view of an account: its own, or one `accessible` lists (subscribed or not, RFC 9670 §1.4). Mail and
   * groupware open through the sharing views; an account without mail for the user has no mail store.
   */
  /** The actor's mail in another user's account; null when the actor reaches none there. */
  const openMailOf = (actor: Actor, id: AccountId) =>
    sharing.openMail(actor, id).catch((err) => {
      if (err instanceof StoreError && err.code === 'STORE_NO_MAILBOX') return null
      throw err
    })

  async function openAccount(principal: JmapPrincipal, id: AccountId = principal.accountId): Promise<JmapAccount> {
    const key = viewKey(principal, id)
    const found = accounts.get(key)
    if (found) {
      found.lastUsed = now()
      // a mailbox may have been shared since the account opened without mail, or its read/unread mode changed: ask
      // again, once for all callers meanwhile
      if (
        !found.isOwn &&
        (!found.hasMail || mailOpened.get(found)?.generation !== (await userState(principal)).generation)
      ) {
        let again = lookingForMail.get(key)
        if (!again) {
          again = (async () => {
            const state = await userState(principal)
            const { generation } = state
            const mail = await openMailOf(state.actor, id)
            if (!mail) return
            const before = mailOpened.get(found)
            if (found.hasMail && mail.settings.seen === before?.seen) {
              await mail.close()
              mailOpened.set(found, { generation, seen: mail.settings.seen })
              return
            }
            // the uploads, files and push watches of the account stay: only its mail store is new
            const old = found.hasMail ? found.store : null
            found.attachMail(mail)
            mailOpened.set(found, { generation, seen: mail.settings.seen })
            if (old) {
              hub.rewatch(principal, id, found)
              old.close().catch((err) => opts.log.warn(`closing stale view of ${id} failed`, err as Error))
            }
          })().finally(() => lookingForMail.delete(key))
          lookingForMail.set(key, again)
        }
        await again
      }
      return found
    }
    let pending = opening.get(key)
    if (!pending) {
      pending = (async () => {
        const own = id === principal.accountId
        if (own) await opts.store.ensureAccount(id)
        const state = await userState(principal)
        const { actor, generation } = state
        const listed = (await accessible(principal)).find((a) => a.account === id)
        if (!listed) throw new MethodError('accountNotFound', `no account ${id}`)
        const mail = await openMailOf(actor, id)
        const account = new JmapAccount(
          mail,
          own ? principal : jmapUserOf(listed.owner),
          now,
          {
            principal,
            actor,
            listed,
            groupware: (signal) => sharing.openGroupware(actor, id, signal),
            ...(filesAllowed.get(listed) && { files: (signal?: Cancellable) => sharing.openFiles(actor, id, signal) }),
            subscriptionsChanged: () => void userState(principal).then(accessChanged),
          },
          id,
        )
        if (mail) mailOpened.set(account, { generation, seen: mail.settings.seen })
        groupware?.attach(account)
        accounts.set(key, account)
        if (own) webPush.refresh(account).catch((err) => opts.log.warn(`web push for ${id} failed`, err as Error))
        return account
      })().finally(() => opening.delete(key))
      opening.set(key, pending)
    }
    return pending
  }

  /** RFC 8620 §3.6.2: an account the user knows nothing in is `accountNotFound`, as if it did not exist. */
  const resolve: AccountResolver = async (ctx: MethodContext, accountId: string) => {
    const id = accountId as AccountId
    if (
      id !== ctx.principal.accountId &&
      !(await accessible(ctx.principal, ctx.signal)).some((a) => a.account === id)
    ) {
      const key = viewKey(ctx.principal, id)
      const stale = accounts.get(key)
      if (stale && !hub.watching(key)) drop(key, stale)
      throw new MethodError('accountNotFound', `no account ${accountId}`)
    }
    return openAccount(ctx.principal, id)
  }

  /** The user's own account, where Principal, ShareNotification and Delegation live (RFC 9670 §1.5.1). */
  const own = async (ctx: MethodContext, accountId: string) => {
    const account = await resolve(ctx, accountId)
    if (!account.isOwn) throw new MethodError('accountNotSupportedByMethod', 'use your own account')
    return account
  }
  const shared = {
    sharing,
    actor: async (ctx: MethodContext) => (await userState(ctx.principal, ctx.signal)).actor,
    accessible: (ctx: MethodContext) => accessible(ctx.principal, ctx.signal),
    own,
    principals,
    shareWithAnyone: opts.shareWithAnyone ?? false,
    sessionAccount: (account: AccessibleAccount, self: JmapPrincipal, base: string) =>
      sessionAccount(account, self, base),
  }

  const sieveScripts = opts.sieveScripts ?? metadataScriptStore(opts.store)
  const sieveCaps = sieveCapabilities({ scripts: sieveScripts })
  const hostname = (opts.hostname ?? 'localhost').toLowerCase()
  const authserv = opts.authserv ?? { own: () => hostname, front: () => null, trusted: () => [hostname] }
  const submission = {
    authserv,
    queue: opts.queue ?? (() => undefined),
    filter: opts.filter ?? (() => undefined),
    route: opts.route ?? defaultRoute,
    now,
    masked,
    ...(opts.dkimKeys && { dkimKeys: opts.dkimKeys }),
  }
  const email = emailMethods(resolve)
  const query = queryMethods(resolve)
  const snoozeWaker = new SnoozeWaker({
    now,
    open: (principal) => openAccount(principal),
    async peek(principal) {
      const mail = await opts.store.open(principal.accountId).catch(() => null)
      if (!mail) return null
      try {
        return await nextWake(new JmapAccount(mail, principal, now))
      } finally {
        await mail.close()
      }
    },
    log: opts.log,
  })
  const sets = emailSetMethods(resolve, {
    hostname: opts.hostname ?? 'localhost',
    now,
    onSnooze: (principal, until) => snoozeWaker.track(principal, until),
  })
  const methods = new Map<string, MethodSpec>([
    ['Core/echo', { capability: CAP.core, handler: async (args) => ({ ...args }) }],
    ...mailboxMethods(resolve),
    ['Email/get', { capability: CAP.mail, handler: email.get }],
    ['Email/changes', { capability: CAP.mail, handler: sets.changes }],
    ['Email/query', { capability: CAP.mail, handler: query.query }],
    ['Email/queryChanges', { capability: CAP.mail, handler: query.queryChanges }],
    ['Email/set', { capability: CAP.mail, handler: sets.set }],
    ['Email/import', { capability: CAP.mail, handler: sets.importEmails }],
    ['Email/copy', { capability: CAP.mail, handler: sets.copy }],
    ['Email/parse', { capability: CAP.mail, handler: sets.parse }],
    ...threadMethods(resolve),
    ...snippetMethods(resolve),
    ...identityMethods(resolve, shared, masked),
    ...submissionMethods(resolve, { ...submission, shared }),
    ...mdnMethods(own, { ...submission, shared }),
    ...vacationMethods(own),
    ...webmailMethods(own, opts.imageProxy ?? (() => undefined), { now }),
    ...maskedEmailMethods(own, masked),
    ...blobMethods(resolve, limits, filesOn),
    ...(filesOn && opts.files ? fileNodeMethods({ resolve, now, maxFileSize: opts.files.maxFileSize }) : []),
    ...quotaMethods(resolve),
    ...(groupware ? contactMethods(resolve, groupware) : []),
    ...(groupware && calendarsOn
      ? calendarMethods(resolve, groupware, calendarLimits, bookingOn ? opts.booking?.meetings : undefined)
      : []),
    ...(bookingOn && opts.booking
      ? bookingMethods(own, { ...opts.booking, expander: opts.expander ?? recurrenceExpander, now })
      : []),
    ...sieveMethods({
      scripts: sieveScripts,
      refuse: refuseSnoozedFileinto(opts.store),
      methodError: (type, description) => new MethodError(type as MethodErrorType, description),
      async upload(ctx: SieveMethodContext, bytes: Uint8Array) {
        const account = await openAccount((ctx as MethodContext).principal)
        return (await storeUpload(account, [bytes], 'application/sieve', limits.maxSizeBlob, ctx.signal)).id
      },
      async download(ctx: SieveMethodContext, blobId: string) {
        const account = await openAccount((ctx as MethodContext).principal)
        return blobBytes(account, blobId, ctx)
      },
    }),
    ...webPush.methods((ctx) => openAccount(ctx.principal)),
    ...principalMethods(shared, groupware && calendarsOn ? groupware : null),
    ...shareNotificationMethods(shared),
    ...delegationMethods(shared),
  ])
  const capabilities = new Set<string>([
    ...Object.values(CAP).filter(
      (c) =>
        (c !== CAP.vapid || opts.vapid) &&
        (c !== CAP.contacts || groupware) &&
        (filesOn || (c !== CAP.filenode && c !== CAP.filenodeDraft)),
    ),
    JMAP_SIEVE_CAPABILITY,
    ...(calendarsOn ? [...CALENDAR_CAPABILITIES, AVAILABILITY_CAPABILITY] : []),
    JMAP_SHARING_CAPABILITIES.principals,
    JMAP_SHARING_CAPABILITIES.mailShare,
    DELEGATION_CAPABILITY,
    WEBMAIL_CAPABILITY,
    MASKED_EMAIL_CAPABILITY,
    SNOOZE_CAPABILITY,
    ...(bookingOn ? [BOOKING_CAPABILITY] : []),
  ])
  const calendarCapabilities = (account: boolean) =>
    calendarsOn
      ? {
          [CALENDAR_CAPABILITIES[0]]: account ? calendarsAccountCapability(calendarLimits) : {},
          [CALENDAR_CAPABILITIES[1]]: {},
        }
      : {}

  const MAIL_ACCOUNT = {
    maxMailboxesPerEmail: null,
    maxMailboxDepth: null,
    maxSizeMailboxName: 1024,
    maxSizeAttachmentsPerEmail: limits.maxSizeBlob,
    emailQuerySortOptions: [
      'receivedAt',
      'size',
      'from',
      'to',
      'subject',
      'sentAt',
      'hasKeyword',
      'allInThreadHaveKeyword',
      'someInThreadHaveKeyword',
    ],
  }
  const SUBMISSION_ACCOUNT = {
    maxDelayedSend: MAX_DELAYED_SEND,
    submissionExtensions: { FUTURERELEASE: [String(MAX_DELAYED_SEND)] },
  }
  const BLOB_ACCOUNT = (files: boolean, mail: boolean) => ({
    maxSizeBlobSet: limits.maxSizeBlob,
    maxDataSources: 64,
    supportedTypeNames: [...(mail ? ['Email', 'Thread', 'Mailbox'] : []), ...(files ? ['FileNode'] : [])],
    supportedDigestAlgorithms: ['sha', 'sha-256'],
  })

  /**
   * RFC 8620 §2 Account for one accessible account: the own account has everything; another's has mail,
   * submission, contacts and calendars only for what the user reaches there, quota read-only, never vacation or Sieve.
   * Every account names its owner (RFC 9670 §1.5.2) for Principal/get in the user's own account.
   */
  function sessionAccount(a: AccessibleAccount, self: JmapPrincipal, base: string) {
    const isOwn = a.namespace === 'personal'
    const mail = isOwn || a.kinds.includes('mailbox') || a.mayCreate.mailbox
    const contacts = groupware !== null && (isOwn || a.kinds.includes('addressbook') || a.mayCreate.addressbook)
    const calendars = calendarsOn && (isOwn || a.kinds.includes('calendar') || a.mayCreate.calendar)
    const files = filesAllowed.get(a) === true && (isOwn || a.kinds.includes('files') || a.mayCreate.files)
    const accountCapabilities: Record<string, unknown> = {
      ...(mail
        ? {
            [CAP.mail]: { ...MAIL_ACCOUNT, mayCreateTopLevelMailbox: isOwn || a.mayCreate.mailbox },
            [JMAP_SHARING_CAPABILITIES.mailShare]: {},
          }
        : {}),
      ...(mail || files ? { [CAP.blob]: BLOB_ACCOUNT(files, mail), [CAP.quota]: {} } : {}),
      ...(files
        ? {
            [CAP.filenode]: fileNodeAccountCapability({
              mayCreateTopLevel: isOwn || a.mayCreate.files,
              base,
            }),
          }
        : {}),
      ...(isOwn || a.send ? { [CAP.submission]: SUBMISSION_ACCOUNT } : {}),
      ...(isOwn ? { [CAP.vacation]: {}, [CAP.mdn]: {}, [JMAP_SIEVE_CAPABILITY]: sieveCaps.account } : {}),
      ...(contacts
        ? { [CAP.contacts]: { maxAddressBooksPerCard: 1, mayCreateAddressBook: isOwn || a.mayCreate.addressbook } }
        : {}),
      ...(calendars
        ? {
            [CALENDAR_CAPABILITIES[0]]: {
              ...calendarsAccountCapability(calendarLimits),
              mayCreateCalendar: isOwn || a.mayCreate.calendar,
            },
            [CALENDAR_CAPABILITIES[1]]: {},
          }
        : {}),
      ...(isOwn
        ? {
            [JMAP_SHARING_CAPABILITIES.principals]: { currentUserPrincipalId: jmapPrincipalId(principalIdOf(self)) },
            [DELEGATION_CAPABILITY]: {},
            [WEBMAIL_CAPABILITY]: {},
            [MASKED_EMAIL_CAPABILITY]: {},
            [SNOOZE_CAPABILITY]: snoozeAccountCapability(),
            ...(calendarsOn
              ? { [AVAILABILITY_CAPABILITY]: { maxAvailabilityDuration: MAX_AVAILABILITY_DAYS * 86_400 } }
              : {}),
          }
        : {}),
      [JMAP_SHARING_CAPABILITIES.owner]: {
        accountIdForPrincipal: self.accountId,
        principalId: jmapPrincipalId(isOwn ? principalIdOf(self) : a.owner.id),
      },
    }
    return {
      name: isOwn ? (self.emails[0] ?? self.username) : (a.owner.emails[0] ?? a.owner.name),
      isPersonal: isOwn,
      isReadOnly: !isOwn && a.readOnly,
      accountCapabilities,
    }
  }

  /** Where the user's pages are served: their primary address's mail domain, under the origin's scheme and port. */
  function bookingUrl(principal: JmapPrincipal, base: string): string {
    // an in-process call has no origin: its pages are on https
    const origin = new URL(opts.booking?.publicUrl || base || 'https://localhost')
    origin.hostname = ownerDomain(principal)
    return `${origin.origin}/book/`
  }

  /** `{ defaultLanguage }`, or nothing where the server names none. */
  async function defaultLanguage(
    principal: JmapPrincipal,
    signal?: Cancellable,
  ): Promise<{ defaultLanguage?: string }> {
    const language = (await opts.defaultLanguage?.(principal, signal)) ?? ''
    return language === '' ? {} : { defaultLanguage: language }
  }

  async function sessionObject(principal: JmapPrincipal, base: string, signal?: Cancellable): Promise<SessionObject> {
    const id = principal.accountId
    const listed = (await accessible(principal, signal)).filter((a) => a.namespace === 'personal' || a.subscribed)
    const wsBase = base.replace(/^http/, 'ws')
    const { maxSizeBlob: _memory, ...coreLimits } = limits
    const pages = bookingOn && (await opts.booking?.allowed(principal, signal)) !== false
    const videoCalls = bookingOn && ((await opts.booking?.meetings?.available(principal, signal)) ?? false)
    // a domain without booking pages keeps the capability while its events can have video calls: the webmail reads that from it
    const bookingForUser = pages || videoCalls
    const body = {
      capabilities: {
        [CAP.core]: { ...coreLimits, collationAlgorithms: COLLATIONS },
        [CAP.mail]: {},
        [CAP.submission]: {},
        [CAP.vacation]: {},
        [CAP.websocket]: { url: `${wsBase}${PATHS.ws}`, supportsPush: true },
        [CAP.blob]: {},
        [CAP.quota]: {},
        ...(groupware ? { [CAP.contacts]: {} } : {}),
        [CAP.mdn]: {},
        [JMAP_SIEVE_CAPABILITY]: sieveCaps.session,
        ...calendarCapabilities(false),
        ...(opts.vapid ? { [CAP.vapid]: { applicationServerKey: toBase64url(opts.vapid.publicKey) } } : {}),
        ...(filesOn ? sessionFileCapabilities() : {}),
        [JMAP_SHARING_CAPABILITIES.principals]: {},
        [JMAP_SHARING_CAPABILITIES.mailShare]: {},
        [DELEGATION_CAPABILITY]: {},
        // the authserv-ids whose topmost Authentication-Results field the webmail trusts
        [WEBMAIL_CAPABILITY]: { authservIds: authserv.trusted(), ...(await defaultLanguage(principal, signal)) },
        [MASKED_EMAIL_CAPABILITY]: {},
        [SNOOZE_CAPABILITY]: {},
        ...(calendarsOn ? { [AVAILABILITY_CAPABILITY]: {} } : {}),
        ...(bookingForUser
          ? {
              [BOOKING_CAPABILITY]: {
                url: bookingUrl(principal, base),
                videoProvider: opts.booking?.video?.()?.id ?? null,
                videoCalls,
                ...(pages ? {} : { pages: false }),
              },
            }
          : {}),
      },
      accounts: Object.fromEntries(listed.map((a) => [a.account, sessionAccount(a, principal, base)])),
      primaryAccounts: Object.fromEntries(
        [
          CAP.mail,
          CAP.submission,
          CAP.vacation,
          CAP.blob,
          CAP.quota,
          CAP.contacts,
          CAP.mdn,
          JMAP_SIEVE_CAPABILITY,
          JMAP_SHARING_CAPABILITIES.principals,
          JMAP_SHARING_CAPABILITIES.mailShare,
          DELEGATION_CAPABILITY,
          WEBMAIL_CAPABILITY,
          MASKED_EMAIL_CAPABILITY,
          SNOOZE_CAPABILITY,
        ]
          .filter((c) => c !== CAP.contacts || groupware)
          .concat(calendarsOn ? [...CALENDAR_CAPABILITIES, AVAILABILITY_CAPABILITY] : [])
          .concat(bookingForUser ? [BOOKING_CAPABILITY] : [])
          .concat(filesOn ? [CAP.filenode] : [])
          .map((c) => [c, id]),
      ),
      username: principal.username,
      apiUrl: `${base}${PATHS.api}`,
      downloadUrl: `${base}${PATHS.download}/{accountId}/{blobId}/{name}?accept={type}`,
      uploadUrl: `${base}${PATHS.upload}/{accountId}/`,
      eventSourceUrl: `${base}${PATHS.eventSource}?types={types}&closeafter={closeafter}&ping={ping}`,
    }
    const state = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16)
    return { ...body, state }
  }

  const baseOf = (request: Request) => publicBase(request, opts.publicUrl, opts.ownHost)

  const requestLog = (principal: JmapPrincipal | null) =>
    opts.log.child({
      conn_id: `jmap-${randomBytes(6).toString('hex')}` as SessionId,
      origin: 'jmap',
      ...(principal ? { account: principal.accountId } : {}),
    })

  async function api(request: Request, principal: JmapPrincipal, log: Logger, signal: Cancellable) {
    const release = acquire(inFlight, principal.username, limits.maxConcurrentRequests)
    if (!release)
      return problem(400, 'urn:ietf:params:jmap:error:limit', 'too many concurrent requests', {
        limit: 'maxConcurrentRequests',
      })
    try {
      const bytes = await readBody(request, limits.maxSizeRequest)
      if (!bytes)
        return problem(400, 'urn:ietf:params:jmap:error:limit', 'request too large', { limit: 'maxSizeRequest' })
      let body: unknown
      try {
        body = JSON.parse(Buffer.from(bytes).toString('utf8'))
      } catch {
        return problem(400, 'urn:ietf:params:jmap:error:notJSON', 'the body is not valid JSON')
      }
      let req: ReturnType<typeof parseRequest>
      try {
        req = parseRequest(body, limits, capabilities)
      } catch (err) {
        const e = err as RequestError
        return problem(e.status, `urn:ietf:params:jmap:error:${e.type}`, e.message, { ...e.extra })
      }
      const base = await baseOf(request)
      const response = await dispatch(req, {
        methods,
        capabilities,
        limits,
        principal,
        log,
        signal,
        base,
        sessionState: async () => (await sessionObject(principal, base, signal)).state,
      })
      return json(response)
    } finally {
      release()
    }
  }

  async function call(
    principal: JmapPrincipal,
    body: unknown,
    signal?: Cancellable,
    options: { readonly limited?: boolean } = {},
  ): Promise<JmapResponse> {
    const release =
      options.limited === false ? () => {} : acquire(inFlight, principal.username, limits.maxConcurrentRequests)
    if (!release) throw new RequestError('limit', 'too many concurrent requests', { limit: 'maxConcurrentRequests' })
    try {
      const req = parseRequest(body, limits, capabilities)
      const base = opts.publicUrl?.replace(/\/$/, '') ?? ''
      return await dispatch(req, {
        methods,
        capabilities,
        limits,
        principal,
        log: requestLog(principal),
        signal,
        base,
        sessionState: async () => (await sessionObject(principal, base, signal)).state,
      })
    } finally {
      release()
    }
  }

  /**
   * An account the user reaches mail or files in, for the upload and download endpoints; null answers 404. An upload
   * into another's account needs a right to add content there.
   */
  async function blobAccount(principal: JmapPrincipal, accountId: string, upload: boolean, signal?: Cancellable) {
    const id = accountId as AccountId
    if (id !== principal.accountId && !(await accessible(principal, signal)).some((a) => a.account === id)) return null
    const account = await openAccount(principal, id)
    if (account.hasMail) return account
    const view = await account.filesOrNull(signal)
    if (!view) return null
    if (!upload || view.isOwner) return account
    return (await view.shares(signal)).some((s) => s.rights.includes('i')) ? account : null
  }

  /**
   * Push for every account of the user's session (RFC 8620 §7). When the user's access changes (`watchAccess`) the
   * channel follows: an account that appears sends all its states; the own account its new ShareNotification state.
   */
  async function subscribeUser(
    principal: JmapPrincipal,
    types: readonly string[] | null,
    send: (changed: Changed) => void,
    initial?: Readonly<Record<string, TypeState>>,
  ): Promise<() => void> {
    const ids = async () =>
      (await accessible(principal)).filter((a) => a.namespace === 'personal' || a.subscribed).map((a) => a.account)
    let current = await ids()
    let sub = await hub.subscribe(principal, current, types, send, initial)
    const state = await userState(principal)
    let queue = Promise.resolve()
    let stopped = false
    const follow = () => {
      queue = queue
        .then(async () => {
          if (stopped) return
          const next = await ids()
          if (stopped) return
          const known = Object.fromEntries(sub.last)
          sub()
          current = next
          sub = await hub.subscribe(
            principal,
            next,
            types,
            send,
            Object.fromEntries(next.map((id) => [id, known[id] ?? {}])),
          )
          // a stop while this subscribed would otherwise leave the new subscription running
          if (stopped) sub()
        })
        .catch((err) => opts.log.warn('following an access change failed', err as Error))
    }
    state.onAccess.add(follow)
    // an access change before `follow` was added went unseen
    if (!sameAccounts(await ids(), current)) follow()
    return () => {
      stopped = true
      state.onAccess.delete(follow)
      sub()
    }
  }

  async function upload(request: Request, principal: JmapPrincipal, accountId: string, signal: Cancellable) {
    if (request.method !== 'POST') return problem(405, 'about:blank', 'POST only')
    const account = await blobAccount(principal, accountId, true, signal)
    if (!account) return problem(404, 'about:blank', 'no such account')
    const release = acquire(uploadsInFlight, principal.username, limits.maxConcurrentUpload)
    if (!release)
      return problem(400, 'urn:ietf:params:jmap:error:limit', 'too many concurrent uploads', {
        limit: 'maxConcurrentUpload',
      })
    const tooMuchPending = () =>
      problem(413, 'urn:ietf:params:jmap:error:limit', 'too many unreferenced uploads', { limit: 'maxPendingUpload' })
    try {
      const announced = Number(request.headers.get('content-length') ?? 0)
      if (announced > limits.maxSizeUpload)
        return problem(413, 'urn:ietf:params:jmap:error:limit', `upload is over ${limits.maxSizeUpload} bytes`, {
          limit: 'maxSizeUpload',
        })
      const pending = opts.files ? account.pendingUploadBytes() : 0
      if (opts.files && pending + announced > opts.files.maxPendingUpload) return tooMuchPending()
      const type = request.headers.get('content-type') ?? 'application/octet-stream'
      const body = (request.body ?? []) as AsyncIterable<Uint8Array>
      const result = await storeUpload(account, body, type, limits.maxSizeUpload, signal)
      if (opts.files && pending + result.size > opts.files.maxPendingUpload) {
        account.uploads.delete(result.id)
        return tooMuchPending()
      }
      return json({ accountId, blobId: result.id, type, size: result.size }, 201)
    } catch (err) {
      if (err instanceof UploadTooLarge)
        return problem(413, 'urn:ietf:params:jmap:error:limit', err.message, { limit: 'maxSizeUpload' })
      throw err
    } finally {
      release()
    }
  }

  /** Direct HTTP Write: node ids are unique across the server, so the account is whichever of the user's holds the id. */
  async function writeFile(request: Request, principal: JmapPrincipal, id: string, signal: Cancellable) {
    let target: WriteTarget | null = null
    for (const listed of await accessible(principal, signal)) {
      if (!filesAllowed.get(listed) || !(listed.namespace === 'personal' || listed.kinds.includes('files'))) continue
      const view = await (await openAccount(principal, listed.account)).filesOrNull(signal)
      const [node] = (await view?.get([id as FileNodeId], signal)) ?? []
      if (view && node) {
        target = { view, node }
        break
      }
    }
    const response = await writeContent(request, target, {
      now,
      origin: { protocol: 'jmap', principal: principal.principalId ?? null, session: null },
      signal,
    })
    for (const [k, v] of Object.entries(CORS)) response.headers.set(k, v)
    return response
  }

  async function download(request: Request, principal: JmapPrincipal, rest: string[], signal: Cancellable) {
    const decoded = rest.map(safeDecode)
    if (decoded.some((s) => s === null)) return problem(400, 'about:blank', 'invalid percent-encoding')
    const [accountId, blobId, name] = decoded as (string | undefined)[]
    const account = accountId && blobId ? await blobAccount(principal, accountId, false, signal) : null
    if (!account || !blobId) return problem(404, 'about:blank', 'not found')
    if (account.hasMail) await account.view.sync(signal)
    const blob = await resolveBlob(account, blobId, { signal })
    if (!blob) return problem(404, 'about:blank', 'not found')
    const accept = new URL(request.url).searchParams.get('accept') || blob.type
    const headers = {
      ...downloadHeaders({ name: name ?? 'download', mediaType: accept, etag: blob.id, modified: null }),
      // a blob id names its bytes for ever
      'cache-control': 'private, immutable, max-age=31536000',
      ...CORS,
    }
    const h = (n: string) => request.headers.get(n)
    const conditions = evaluateConditions(
      request.method,
      { ifMatch: h('if-match'), ifNoneMatch: h('if-none-match'), ifModifiedSince: null, ifUnmodifiedSince: null },
      { etag: blob.id, modified: 0 },
    )
    if (conditions === 'not-modified') return new Response(null, { status: 304, headers })
    if (conditions === 'precondition-failed') return new Response(null, { status: 412, headers })
    const wanted = ifRangeAllows(h('if-range'), { etag: blob.id, modified: 0 })
      ? parseRange(h('range'), blob.size)
      : ({ kind: 'full' } as const)
    const sized = { ...headers, ...rangeHeaders(wanted, blob.size) }
    if (wanted.kind === 'unsatisfiable') return new Response(null, { status: 416, headers: sized })
    const body =
      request.method === 'HEAD'
        ? null
        : wanted.kind === 'partial'
          ? await blob.openRange(wanted.range.start, wanted.range.end, signal)
          : await blob.open(signal)
    return new Response(body, { status: wanted.kind === 'partial' ? 206 : 200, headers: sized })
  }

  /**
   * CalendarAlerts of the user's own account and of each shared account with a subscribed calendar, following
   * the user's access.
   */
  async function watchAlerts(
    alerts: CalendarAlerts,
    principal: JmapPrincipal,
    emit: (alert: CalendarAlert, due: Due) => void,
    log: Logger,
    watchOptions?: WatchOptions,
  ): Promise<() => void> {
    const stops = new Map<AccountId, () => void>()
    let stopped = false
    // the catch-up and the delay are for a watch's start; an account the user gains access to later starts clean
    let startOptions = watchOptions
    const follow = async () => {
      const ids = (await accessible(principal))
        .filter((a) => a.namespace === 'personal' || (a.subscribed && a.kinds.includes('calendar')))
        .map((a) => a.account)
      for (const [id, stop] of stops)
        if (!ids.includes(id)) {
          stop()
          stops.delete(id)
        }
      for (const id of ids) {
        const account = await openAccount(principal, id)
        if (!stopped && !stops.has(id))
          stops.set(
            id,
            alerts.watch(account, emit, (err) => log.warn('calendar alerts failed', err), startOptions),
          )
      }
      startOptions = undefined
    }
    const state = await userState(principal)
    const first = follow()
    let queue = first.catch(() => {})
    const onAccess = () => {
      queue = queue.then(follow).catch((err) => log.warn('following calendar alerts failed', err as Error))
    }
    // added before the first read ends: an access change meanwhile runs `follow` again, after it
    state.onAccess.add(onAccess)
    try {
      await first
    } catch (err) {
      state.onAccess.delete(onAccess)
      throw err
    }
    return () => {
      stopped = true
      state.onAccess.delete(onAccess)
      for (const stop of stops.values()) stop()
    }
  }

  /**
   * Keeps a push channel to the credentials that opened it: the request is authenticated again when the principal's
   * credentials change in this process, and every `recheckMs` for other processes; `end` runs once it no longer names
   * the same principal (password changed, session revoked, account disabled).
   */
  function holdCredentials(
    request: Request,
    client: JmapClient | undefined,
    principal: JmapPrincipal,
    log: Logger,
    end: () => void,
  ): () => void {
    let checking = false
    const check = async () => {
      if (checking) return
      checking = true
      try {
        const again = await opts.authenticate(request, undefined, client)
        if (again?.principalId !== principal.principalId) {
          log.info('credentials changed: push channel closed')
          end()
        }
      } finally {
        checking = false
      }
    }
    const recheck = () => void check().catch((err) => log.warn('re-checking credentials failed', err as Error))
    const timer = setInterval(recheck, opts.recheckMs ?? 60_000)
    timer.unref()
    const unsubscribe =
      opts.credentialEvents?.subscribe((id) => {
        if (id === principal.principalId) recheck()
      }) ?? (() => {})
    return () => {
      clearInterval(timer)
      unsubscribe()
    }
  }

  /** RFC 8620 §7.3 EventSource. */
  async function eventSource(
    request: Request,
    principal: JmapPrincipal,
    log: Logger,
    signal: Cancellable,
    client: JmapClient | undefined,
  ) {
    const releaseSlot = acquire(pushInFlight, principal.username, MAX_PUSH_CHANNELS_PER_USER)
    if (!releaseSlot)
      return problem(429, 'urn:ietf:params:jmap:error:limit', 'too many concurrent push channels', {
        limit: 'maxConcurrentPushChannels',
      })
    const params = new URL(request.url).searchParams
    const types = (params.get('types') || '*').split(',')
    const closeAfter = params.get('closeafter') === 'state'
    const rawPing = Number(params.get('ping') ?? 0)
    // RFC 8620 §7.3: ping is an UnsignedInt in seconds; fractional values < 1 s cannot arm tight timers
    const ping =
      Number.isFinite(rawPing) && rawPing >= 1 ? Math.min(Math.floor(rawPing), opts.maxPingSeconds ?? 300) : 0
    // the client may leave at any await below: whatever setup takes after that is released at once
    const held = [releaseSlot]
    let open = true
    const stop = () => {
      open = false
      for (const release of held.splice(0)) release()
    }
    const hold = (release: () => void) => {
      if (open) held.push(release)
      else release()
    }
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined
    const end = () => {
      if (!open) return
      stop()
      controller?.close()
    }
    signal?.addEventListener('abort', end, { once: true })
    if (signal?.aborted) end()
    try {
      await openAccount(principal)
    } catch (err) {
      stop()
      throw err
    }
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start: async (c) => {
        controller = c
        if (!open) return c.close()
        const write = (event: string, data: unknown) => {
          if (open) c.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
        }
        try {
          hold(
            await subscribeUser(principal, types, (changed: Changed) => {
              write('state', { '@type': 'StateChange', changed })
              if (closeAfter) end()
            }),
          )
          if (ping > 0) {
            const timer = setInterval(() => write('ping', { interval: ping }), ping * 1000)
            hold(() => clearInterval(timer))
          }
          // draft-ietf-jmap-calendars §6.4: the CalendarAlert pseudo-type, sent as the `calendarAlert` event
          if (alerts && (types.includes('*') || types.includes('CalendarAlert')))
            hold(await watchAlerts(alerts, principal, (a) => write('calendarAlert', a), log))
          hold(holdCredentials(request, client, principal, log, end))
          channels.add(end)
          hold(() => channels.delete(end))
          if (open) c.enqueue(encoder.encode(': jmap push\n\n'))
        } catch (err) {
          stop()
          throw err
        }
      },
      cancel: stop,
    })
    return new Response(stream, {
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        'x-accel-buffering': 'no',
        ...CORS,
      },
    })
  }

  async function handle(request: Request, signal?: Cancellable, client?: JmapClient): Promise<Response> {
    const url = new URL(request.url)
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS })
    // the direct write is a file transfer: an app password scoped `files` reaches it
    const service = url.pathname.startsWith(`${PATHS.filesWrite}/`) ? FILES_SERVICE : undefined
    const principal = await opts.authenticate(request, signal, client, service)
    const log = requestLog(principal)
    const session = log.context.conn_id as SessionId | undefined
    const started = performance.now()
    // an authenticated request is one JMAP session for metrics (sessions_total, session_duration_seconds)
    if (principal && session) publishDiagnostic('haraka:session:start', { session, protocol: 'jmap' })
    try {
      if (!principal) return unauthorized()
      const path = url.pathname
      if (path === PATHS.wellKnown || path === `${PATHS.wellKnown}/` || path === PATHS.session) {
        if (request.method !== 'GET') return problem(405, 'about:blank', 'GET only')
        return json(await sessionObject(principal, await baseOf(request), signal))
      }
      if (path === PATHS.api || path === `${PATHS.api}/`) {
        if (request.method !== 'POST') return problem(405, 'about:blank', 'POST only')
        return await api(request, principal, log, signal)
      }
      if (path.startsWith(`${PATHS.upload}/`)) {
        const accountId = safeDecode(path.slice(PATHS.upload.length + 1).replace(/\/$/, ''))
        if (accountId === null) return problem(400, 'about:blank', 'invalid percent-encoding')
        return await upload(request, principal, accountId, signal)
      }
      if (path.startsWith(`${PATHS.download}/`)) {
        if (request.method !== 'GET' && request.method !== 'HEAD')
          return problem(405, 'about:blank', 'GET or HEAD only')
        return await download(request, principal, path.slice(PATHS.download.length + 1).split('/'), signal)
      }
      if (path.startsWith(`${PATHS.filesWrite}/`)) {
        const id = safeDecode(path.slice(PATHS.filesWrite.length + 1))
        if (id === null) return problem(400, 'about:blank', 'invalid percent-encoding')
        if (!opts.files) return problem(404, 'about:blank', 'not found')
        return await writeFile(request, principal, id, signal)
      }
      if (path === PATHS.eventSource || path === `${PATHS.eventSource}/`)
        return await eventSource(request, principal, log, signal, client)
      if (path === PATHS.ws) return problem(426, 'about:blank', 'WebSocket upgrade required', {})
      return problem(404, 'about:blank', 'not found')
    } catch (err) {
      if (signal?.aborted) log.debug(`${request.method} ${url.pathname} aborted`)
      else log.error(`${request.method} ${url.pathname} failed`, err as Error)
      return problem(500, 'about:blank', 'internal error')
    } finally {
      if (principal && session)
        publishDiagnostic('haraka:session:end', {
          session,
          protocol: 'jmap',
          durationMs: performance.now() - started,
        })
    }
  }

  /** RFC 8887 JMAP over WebSocket. */
  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, from?: JmapClient): Promise<void> {
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v)
    // the shared listener passes the client it resolved (trusted proxies); a standalone server has only the socket
    const client = from ?? {
      ip: req.socket.remoteAddress ?? '',
      secure: (req.socket as { encrypted?: boolean }).encrypted === true,
    }
    // the scheme the browser used, so a cookie handshake's Origin can match the request's own origin
    const own = new Request(`${client.secure ? 'https' : 'http'}://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`)
    const base = await baseOf(own)
    const handshake = new Request(`${base}${req.url ?? '/'}`, { headers })
    const principal = await opts.authenticate(handshake, undefined, client)
    if (!principal) {
      socket.end(
        'HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="jmap", Bearer\r\nContent-Length: 0\r\n\r\n',
      )
      return
    }
    const releaseSlot = acquire(pushInFlight, principal.username, MAX_PUSH_CHANNELS_PER_USER)
    if (!releaseSlot) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\n\r\n')
      return
    }
    const ws = upgradeWebSocket(req, socket, head, {
      protocols: ['jmap'],
      requireProtocol: true,
      maxMessageBytes: limits.maxSizeRequest,
      // a client this far behind on reading its replies is dropped instead of buffered for
      maxBufferedBytes: limits.maxSizeRequest,
      pingIntervalMs: opts.webSocketPingMs ?? WS_PING_MS,
    })
    if (!ws) {
      releaseSlot()
      return
    }
    const log = requestLog(principal)
    log.info('websocket open')
    let unsubscribe: (() => void) | null = null
    let release = () => {}
    let gone = false
    const end = () => ws.close(CloseCode.goingAway, 'server shutting down')
    channels.add(end)
    // registered before any await, so a socket that closes during setup still frees its slot
    ws.on('close', () => {
      gone = true
      release()
      releaseSlot()
      channels.delete(end)
      // a WebSocketPushEnable still running subscribes after this point
      void queue.then(() => unsubscribe?.())
      log.info('websocket closed')
    })
    // messages run one at a time, after the setup, so a request sent right after the handshake is not lost and one
    // after WebSocketPushEnable sees the subscription in place
    let queue: Promise<void> = openAccount(principal).then(
      () => {
        if (!gone)
          release = holdCredentials(handshake, client, principal, log, () =>
            ws.close(CloseCode.policyViolation, 'credentials changed'),
          )
      },
      (err) => {
        log.error('websocket setup failed', err as Error)
        ws.close(CloseCode.internalError, 'internal error')
      },
    )
    const send = (o: unknown) => ws.send(JSON.stringify(o))
    const pushState = (states: Readonly<Record<string, TypeState>>) =>
      createHash('sha256').update(JSON.stringify(states)).digest('hex').slice(0, 16)
    const known = new Map<string, Readonly<Record<string, TypeState>>>()
    ws.on('message', (text: string) => {
      // queued messages count as requests in flight, so a client cannot queue without bound
      const slot = acquire(inFlight, principal.username, limits.maxConcurrentRequests)
      if (!slot) {
        send({
          '@type': 'RequestError',
          type: 'urn:ietf:params:jmap:error:limit',
          status: 400,
          limit: 'maxConcurrentRequests',
          detail: 'too many concurrent requests',
        })
        return
      }
      const handle = async () => {
        if (ws.closed) return
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(text)
        } catch {
          send({ '@type': 'RequestError', type: 'urn:ietf:params:jmap:error:notJSON', status: 400, detail: 'not JSON' })
          return
        }
        const requestId = typeof msg.id === 'string' ? msg.id : undefined
        if (msg['@type'] === 'Request') {
          try {
            const req = parseRequest(msg, limits, capabilities)
            const response = await dispatch(req, {
              methods,
              capabilities,
              limits,
              principal,
              log,
              signal: undefined,
              base,
              sessionState: async () => (await sessionObject(principal, base)).state,
            })
            send({ '@type': 'Response', ...(requestId ? { requestId } : {}), ...response })
          } catch (err) {
            // parseRequest throws only RequestError; dispatch reports method failures inside the response
            const e = err as RequestError
            send({ '@type': 'RequestError', ...(requestId ? { requestId } : {}), ...e.toJSON() })
          }
        } else if (msg['@type'] === 'WebSocketPushEnable') {
          unsubscribe?.()
          const types = Array.isArray(msg.dataTypes) ? (msg.dataTypes as string[]) : null
          const initial = typeof msg.pushState === 'string' ? known.get(msg.pushState) : undefined
          const all: Record<string, TypeState> = { ...(initial ?? {}) }
          unsubscribe = await subscribeUser(
            principal,
            types,
            (changed) => {
              for (const [id, s] of Object.entries(changed)) all[id] = { ...(all[id] ?? {}), ...s }
              const state = pushState(all)
              if (known.size >= MAX_WS_PUSH_STATES) known.delete(known.keys().next().value as string)
              known.set(state, structuredClone(all))
              send({ '@type': 'StateChange', changed, pushState: state })
            },
            initial,
          )
        } else if (msg['@type'] === 'WebSocketPushDisable') {
          unsubscribe?.()
          unsubscribe = null
        } else
          send({
            '@type': 'RequestError',
            type: 'urn:ietf:params:jmap:error:notRequest',
            status: 400,
            detail: 'unknown message type',
            ...(requestId ? { requestId } : {}),
          })
      }
      queue = queue
        .then(handle)
        .catch((err) => log.error('websocket message failed', err as Error))
        .finally(slot)
    })
  }

  return {
    methods,
    capabilities,
    handle,
    call,
    session: (principal, signal) => sessionObject(principal, opts.publicUrl?.replace(/\/$/, '') ?? '', signal),
    upgrade,
    stats: () => ({ accounts: accounts.size, channels: channels.size }),
    async resumePush(users) {
      if (!alerts) return
      for (const user of users) {
        if (closed) return
        const key = viewKey(user, user.accountId)
        const known = accounts.has(key)
        try {
          const account = await openAccount(user)
          await webPush.refresh(account)
          // a scan over every user must not leave every account open
          if (!known && !hub.watching(key)) drop(key, account)
        } catch (err) {
          opts.log.warn(`resuming web push for ${user.username} failed`, err as Error)
        }
      }
    },
    resumeSnooze: (users) => snoozeWaker.scan(users),
    wakeSnoozed: () => snoozeWaker.wakeDue(),
    calendarNotification: async (principal, n) => recordCalendarEventNotification(await openAccount(principal), n),
    async close() {
      if (closed) return
      closed = true
      clearInterval(evictTimer)
      await snoozeWaker.close()
      for (const end of [...channels]) end()
      webPush.close()
      ownClaims?.close()
      hub.close()
      for (const a of accounts.values()) if (a.hasMail) await a.store.close()
      accounts.clear()
      for (const pending of users.values()) (await pending.catch(() => null))?.stop()
      users.clear()
      await standalone?.close()
    },
  }
}
