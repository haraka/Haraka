import type { Cancellable, Logger } from 'haraka/core'
import {
  type Collection,
  type CollectionId,
  type CollectionKind,
  GroupwareError,
  type GroupwareOrigin,
  type GroupwareParser,
  type GroupwareService,
  type GroupwareStore,
  createICalendarCodec,
  type ICalendarCodec,
  indexWindow,
  intlTimeZones,
  type IndexOptions,
  type JCal,
  type ParsedCalendar,
  type ParsedCard,
  type RecurrenceExpander,
  type SyncToken,
  UidConflictError,
} from '#groupware'
import type { JmapAccount } from '../account.ts'
import type { MethodContext } from '../dispatch.ts'
import type { JmapPrincipal } from '../protocol.ts'
import { MethodError, SetError } from '../errors.ts'

/**
 * JMAP state of the groupware types: the account's groupware token with a `g` prefix, so a state from the
 * metadata-backed contacts before the contacts migration (a mail MODSEQ stamp) is never read as a token.
 */
export const gwState = (token: SyncToken) => `g${token}`

export function parseGwState(state: string): SyncToken | null {
  return /^g(0|[1-9]\d{0,18})$/.test(state) ? BigInt(state.slice(1)) : null
}

/**
 * Sends the iTIP messages a calendar change by `principal` implies (RFC 6638 implicit scheduling); `sentBy` is the
 * delegate who made the change for `principal` (SENT-BY, the delegate as the message's sender). Answers the organizer's
 * copy with each attendee's SCHEDULE-STATUS when that differs from `after`, to be stored; else null.
 */
export type SchedulingSender = (
  principal: JmapPrincipal,
  before: JCal | null,
  after: JCal | null,
  signal?: Cancellable,
  sentBy?: JmapPrincipal | null,
) => Promise<JCal | null | void>

export interface GroupwareOptions {
  readonly service: GroupwareService
  readonly parser: GroupwareParser
  /** The recurrence expander: JMAP expandRecurrences and exact time-range checks of recurring events. */
  readonly expander?: RecurrenceExpander
  readonly log: Logger
  /** JMAP Calendars is on (`jmap.ini [calendars] enabled`). */
  readonly calendars?: boolean
  /** `sendSchedulingMessages`; without it a change that would schedule fails with `noSupportedScheduleMethods`. */
  readonly schedule?: SchedulingSender
  /** Runs once per account, before its first use (the contacts migration). */
  readonly onOpen?: (account: JmapAccount, store: GroupwareStore, signal?: Cancellable) => Promise<void>
  /** Wraps the user's own groupware after `onOpen` (the company directory book). */
  readonly overlay?: (account: JmapAccount, store: GroupwareStore) => GroupwareStore
}

/** The newest token per kind for push (one counter for both kinds). */
export interface KindTokens {
  calendar: SyncToken
  addressbook: SyncToken
}

interface Opened {
  readonly store: Promise<GroupwareStore>
  tokens: KindTokens | null
}

const attached = new WeakMap<JmapAccount, Groupware>()

/** The groupware the server attached to an account; undefined when the server runs without one. */
export const groupwareOf = (account: JmapAccount): Groupware | undefined => attached.get(account)

/** One server's groupware service as JMAP uses it: per-account stores, parsing, origins, changes. */
export class Groupware {
  readonly service: GroupwareService
  readonly parser: GroupwareParser
  readonly expander: RecurrenceExpander | undefined
  /** iCalendar ⇄ JSCalendar, with the expander when there is one (it tells RDATEs from rule instances). */
  readonly codec: ICalendarCodec
  readonly log: Logger
  readonly calendars: boolean
  readonly schedule: SchedulingSender | undefined
  readonly #onOpen: GroupwareOptions['onOpen']
  readonly #overlay: GroupwareOptions['overlay']
  readonly #open = new WeakMap<JmapAccount, Opened>()

  constructor(opts: GroupwareOptions) {
    this.service = opts.service
    this.parser = opts.parser
    this.expander = opts.expander
    this.codec = createICalendarCodec(opts.expander ? { expander: opts.expander } : {})
    this.log = opts.log
    this.calendars = opts.calendars ?? false
    this.schedule = opts.schedule
    this.#onOpen = opts.onOpen
    this.#overlay = opts.overlay
  }

  attach(account: JmapAccount): void {
    attached.set(account, this)
  }

  #opened(account: JmapAccount, signal?: Cancellable): Opened {
    let o = this.#open.get(account)
    if (!o) {
      const store = (async () => {
        // the server's accounts open the actor's GroupwareView; a bare account is its owner's own
        const s = await (account.access ? account.access.groupware(signal) : this.service.open(account.id, signal))
        if (!account.isOwn) return s
        await this.#onOpen?.(account, s, signal)
        return this.#overlay ? this.#overlay(account, s) : s
      })()
      o = { store, tokens: null }
      this.#open.set(account, o)
      // a failed open (or migration) is retried by the next request
      store.catch(() => this.#open.delete(account))
    }
    return o
  }

  /** The account's groupware as the user sees it; `accountNotSupportedByMethod` when it reaches none there. */
  async store(account: JmapAccount, signal?: Cancellable): Promise<GroupwareStore> {
    try {
      return await this.#opened(account, signal).store
    } catch (err) {
      if (err instanceof GroupwareError && err.code === 'GW_NO_COLLECTION')
        throw new MethodError('accountNotSupportedByMethod', `no calendars or address books in account ${account.id}`)
      throw err
    }
  }

  origin(ctx: Pick<MethodContext, 'principal'>): GroupwareOrigin {
    return { via: 'jmap', session: null, principal: ctx.principal.principalId ?? null }
  }

  indexOptions(now: number): IndexOptions {
    return { window: indexWindow(now), timeZones: intlTimeZones }
  }

  parseCard(bytes: Uint8Array, name: string, now: number): ParsedCard {
    return this.parser.parseObject('addressbook', bytes, name, this.indexOptions(now))
  }

  parseCalendar(bytes: Uint8Array, name: string, now: number): ParsedCalendar {
    return this.parser.parseObject('calendar', bytes, name, this.indexOptions(now))
  }

  /** Push: the newest token of each kind, moved on by the store's beacons. */
  async kindTokens(account: JmapAccount): Promise<KindTokens> {
    const o = this.#opened(account)
    if (!o.tokens) {
      const token = await (await o.store).token()
      o.tokens ??= { calendar: token, addressbook: token }
    }
    return o.tokens
  }

  /** The groupware types' push states (RFC 8620 §7.1): each kind's newest token. */
  async pushStates(account: JmapAccount): Promise<Record<string, string>> {
    const t = await this.kindTokens(account)
    const addressbook = gwState(t.addressbook)
    const calendar = gwState(t.calendar)
    return {
      AddressBook: addressbook,
      ContactCard: addressbook,
      ...(this.calendars ? { Calendar: calendar, CalendarEvent: calendar } : {}),
    }
  }

  /** Calls `changed` after each beacon of the account's groupware; returns the unsubscribe function. */
  watch(account: JmapAccount, changed: () => void): () => void {
    let stop: (() => void) | null = null
    let stopped = false
    this.store(account)
      .then(async (s) => {
        const tokens = await this.kindTokens(account)
        if (stopped) return
        stop = s.watch((beacon) => {
          // a resync beacon (token 0) means beacons were lost: both kinds may have changed
          if (beacon.token === 0n) {
            s.token().then(
              (t) => {
                tokens.calendar = t
                tokens.addressbook = t
                changed()
              },
              () => {},
            )
            return
          }
          for (const kind of beacon.kinds) if (beacon.token > tokens[kind]) tokens[kind] = beacon.token
          changed()
        })
        // the tokens were read before the watch was in place: a kind changed in between moves to the newest token
        const newest = await s.token()
        let moved = false
        for (const kind of ['calendar', 'addressbook'] as const) {
          const r = await s.changesSince({ kind }, tokens[kind], 1)
          const missed = r.status === 'expired' || r.objects.length > 0 || r.collections.length > 0
          if (missed && newest > tokens[kind]) {
            tokens[kind] = newest
            moved = true
          }
        }
        if (moved) changed()
      })
      .catch((err) => this.log.warn(`groupware watch for ${account.id} failed`, err as Error))
    return () => {
      stopped = true
      stop?.()
    }
  }
}

/** The account's collections of a kind that JMAP shows: never the scheduling inbox (RFC 6638). */
export async function visibleCollections(
  store: GroupwareStore,
  kind: CollectionKind,
  signal?: Cancellable,
): Promise<Collection[]> {
  return (await store.collections(kind, signal)).filter((c) => c.role !== 'inbox')
}

export interface GwChanges {
  readonly oldState: string
  readonly newState: string
  readonly hasMoreChanges: boolean
  readonly created: string[]
  readonly updated: string[]
  readonly destroyed: string[]
}

const PAGE = 1000

/**
 * RFC 8620 §5.2 /changes over the groupware log: `objects` of the kind, or its `collections`. A change
 * created after `since` is `created` (and dropped when also removed); otherwise `updated` or `destroyed`.
 */
export async function gwChanges(
  store: GroupwareStore,
  kind: CollectionKind,
  what: 'objects' | 'collections',
  sinceState: string,
  maxChanges: number | null,
  signal?: Cancellable,
): Promise<GwChanges> {
  const since = parseGwState(sinceState)
  if (since === null) throw new MethodError('cannotCalculateChanges', 'unknown state')
  const current = await store.token(signal)
  if (since > current) throw new MethodError('cannotCalculateChanges', 'state from the future')
  const inbox = new Set((await store.collections(kind, signal)).filter((c) => c.role === 'inbox').map((c) => c.id))
  const out = { created: [] as string[], updated: [] as string[], destroyed: [] as string[] }
  const add = (c: { id: string; createdToken: SyncToken; removed: boolean }) => {
    const isNew = c.createdToken > since
    if (c.removed) {
      if (!isNew) out.destroyed.push(c.id)
    } else (isNew ? out.created : out.updated).push(c.id)
  }
  let from: SyncToken = since
  let token: SyncToken = since
  let more = false
  for (;;) {
    const limit = what === 'objects' ? (maxChanges ?? PAGE) : PAGE
    const r = await store.changesSince({ kind }, from, limit, signal)
    if (r.status === 'expired') throw new MethodError('cannotCalculateChanges', 'the change log was trimmed')
    if (what === 'objects') {
      for (const o of r.objects) if (!inbox.has(o.collection)) add(o)
    } else for (const c of r.collections) if (c.kind === kind && !inbox.has(c.id as CollectionId)) add(c)
    token = r.token
    more = r.more
    if (!more || what === 'objects') break
    from = r.token
  }
  return {
    oldState: sinceState,
    newState: gwState(token),
    hasMoreChanges: more,
    ...out,
  }
}

/** A groupware failure on one object of a /set: the SetError RFC 8620 §5.3 names for it. */
export function gwSetError(err: unknown): SetError {
  if (err instanceof UidConflictError)
    return new SetError('alreadyExists', err.message, { existingId: err.existing.id })
  if (!(err instanceof GroupwareError)) throw err
  switch (err.code) {
    case 'GW_NO_COLLECTION':
    case 'GW_NO_OBJECT':
      return new SetError('notFound', err.message)
    case 'GW_EXISTS':
      return new SetError('alreadyExists', err.message)
    case 'GW_INVALID_DATA':
    case 'GW_UNSUPPORTED':
      return new SetError('invalidProperties', err.message)
    case 'GW_TOO_BIG':
      return new SetError('tooLarge', err.message)
    case 'GW_OVER_QUOTA':
    case 'GW_LIMIT':
      return new SetError('overQuota', err.message)
    case 'GW_FORBIDDEN':
    case 'GW_NO_PERMISSION':
    case 'GW_PRECONDITION':
      return new SetError('forbidden', err.message)
    case 'GW_BUSY':
      return new SetError('serverUnavailable', err.message)
    default:
      throw err
  }
}

/** Runs a groupware write for one /set entry, turning store refusals into SetErrors. */
export async function gwTry<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op()
  } catch (err) {
    throw err instanceof SetError ? err : gwSetError(err)
  }
}
