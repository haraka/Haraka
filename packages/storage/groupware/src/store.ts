import { createServiceRef } from '@haraka/core'
import type { AccountId, Cancellable, PrincipalId, SessionId } from '@haraka/core'
import type { CollectionId, Etag, ObjectId, ScheduleTag, SyncToken } from './ids.ts'
import type { Alert, TimeZoneId } from './jscalendar.ts'
import type { CalendarComponent, CollectionKind, ParsedObject } from './parsed.ts'

/**
 * `inbox` is the RFC 6638 scheduling inbox: incoming iTIP messages a client has not processed. It is a calendar-kind
 * collection the account always has one of; the outbox holds nothing and has no row.
 */
export type CollectionRole = 'default' | 'inbox' | null

export interface Collection {
  readonly id: CollectionId
  readonly kind: CollectionKind
  readonly role: CollectionRole
  /** The URL segment in the home (`/dav/calendars/<account>/<name>/`), unique per account and kind. Fixed once created. */
  readonly name: string
  /** DAV:displayname; JMAP `name`. */
  readonly displayName: string
  readonly description: string | null
  /** CSS colour (JMAP §4); Apple's calendar-color is stored as a dead property and mirrored here. */
  readonly color: string | null
  readonly sortOrder: number
  readonly isSubscribed: boolean
  readonly isVisible: boolean
  /** Calendars: RFC 7809 calendar-timezone-id; also the JMAP `timeZone`. */
  readonly timeZone: TimeZoneId | null
  /** CALDAV:supported-calendar-component-set; `[]` for address books. */
  readonly components: readonly CalendarComponent[]
  /** JMAP `includeInAvailability`; RFC 6638 schedule-calendar-transp `transparent` is `none`. */
  readonly includeInAvailability: 'all' | 'attending' | 'none'
  readonly defaultAlertsWithTime: { readonly [id: string]: Alert } | null
  readonly defaultAlertsWithoutTime: { readonly [id: string]: Alert } | null
  /** WebDAV dead properties (RFC 4918 §4.2): Clark name `{ns}local` → the property element's XML. */
  readonly deadProperties: { readonly [clark: string]: string }
  /** The last change to the collection or anything in it: its sync token and CalendarServer getctag. */
  readonly syncToken: SyncToken
  /** Tokens older than this predate the collection (deleted and re-created under the same name): RFC 6578 says invalid. */
  readonly createdToken: SyncToken
}

export interface CollectionSpec {
  readonly kind: CollectionKind
  readonly name: string
  readonly displayName?: string
  readonly description?: string | null
  readonly color?: string | null
  readonly sortOrder?: number
  readonly timeZone?: TimeZoneId | null
  /** Default: VEVENT and VTODO. */
  readonly components?: readonly CalendarComponent[]
  readonly includeInAvailability?: Collection['includeInAvailability']
  readonly deadProperties?: Collection['deadProperties']
}

/** PROPPATCH and JMAP `/set` updates. A dead property set to null is removed. `role: 'default'` moves the default. */
export interface CollectionPatch {
  readonly displayName?: string
  readonly description?: string | null
  readonly color?: string | null
  readonly sortOrder?: number
  readonly isSubscribed?: boolean
  readonly isVisible?: boolean
  readonly timeZone?: TimeZoneId | null
  readonly components?: readonly CalendarComponent[]
  readonly includeInAvailability?: Collection['includeInAvailability']
  readonly defaultAlertsWithTime?: Collection['defaultAlertsWithTime']
  readonly defaultAlertsWithoutTime?: Collection['defaultAlertsWithoutTime']
  readonly deadProperties?: { readonly [clark: string]: string | null }
  readonly role?: 'default'
}

export interface StoredObject {
  readonly id: ObjectId
  readonly collection: CollectionId
  /** The resource's last path segment, percent-decoded; unique in the collection. */
  readonly name: string
  readonly etag: Etag
  /** Set for scheduling object resources (RFC 6638 §3.2); null otherwise. */
  readonly scheduleTag: ScheduleTag | null
  /** As stored, e.g. `text/calendar; charset=utf-8` or `text/vcard; charset=utf-8`. */
  readonly contentType: string
  readonly size: number
  /** The change that last wrote it. */
  readonly modseq: SyncToken
  /** The change that created it under this id. */
  readonly createdToken: SyncToken
  /** The bytes exactly as written; present when `ObjectFields.data` asked. */
  readonly data?: Uint8Array
  /** Present when `ObjectFields.parsed` asked. */
  readonly parsed?: ParsedObject
}

/** Which heavy parts of a `StoredObject` to read; metadata always comes. */
export interface ObjectFields {
  readonly data?: boolean
  readonly parsed?: boolean
}

/** RFC 9110 §13 conditional request, as DAV and JMAP `ifInState`-free writes use it. */
export type Precondition =
  | { readonly type: 'none' }
  /** If-Match: <etag>. */
  | { readonly type: 'match'; readonly etag: Etag }
  /** If-Match: * — the resource must exist. */
  | { readonly type: 'exists' }
  /** If-None-Match: * — the resource must not exist. */
  | { readonly type: 'absent' }

/** Who caused a change; JMAP CalendarEventNotification `changedBy` and the push origin come from it. */
export interface GroupwareOrigin {
  readonly via: 'caldav' | 'carddav' | 'jmap' | 'imip' | 'admin' | 'import'
  readonly session: SessionId | null
  readonly principal: PrincipalId | null
  /** The sender of an applied iTIP message. */
  readonly calendarAddress?: string
}

export interface PutOptions {
  readonly precondition: Precondition
  /** RFC 6638 §3.2.10 If-Schedule-Tag-Match; checked with `precondition`. */
  readonly ifScheduleTagMatch?: ScheduleTag
  /**
   * The Schedule-Tag after this write. Omitted: unchanged for an existing scheduling object, a new tag for a new one,
   * null for an object without ORGANIZER. The caller decides, because only it knows whether the change was an
   * attendee's PARTSTAT-only update (RFC 6638 §3.2.10).
   */
  readonly scheduleTag?: ScheduleTag | null
  readonly contentType: string
  readonly origin: GroupwareOrigin
}

export interface PutResult {
  readonly id: ObjectId
  readonly etag: Etag
  readonly scheduleTag: ScheduleTag | null
  readonly created: boolean
  readonly token: SyncToken
}

/**
 * Index-only filters. Text, UID, e-mail and component are exact; time ranges are exact inside each row's index window
 * and for non-floating rows, otherwise the hit is marked `exact: false` and the caller re-checks it with the expander
 * (candidate → verify, as mail search).
 */
export interface GroupwareQuery {
  readonly kind: CollectionKind
  /** Null: every collection of `kind` except the scheduling inbox. */
  readonly collections: readonly CollectionId[] | null
  readonly uid?: string
  readonly component?: CalendarComponent
  /** RFC 4791 §9.9: overlaps `[start, end)`; a null bound is open. UTC epoch ms. */
  readonly timeRange?: { readonly start: number | null; readonly end: number | null }
  /** Objects with an alarm triggering in `[start, end)`; the alarm scheduler's poll. */
  readonly alarms?: { readonly start: number; readonly end: number }
  /** Lower-cased terms; all must occur in the index text. */
  readonly text?: readonly string[]
  /** Cards with this e-mail address (lower-cased, exact): contact lookup and iMIP sender checks. */
  readonly email?: string
}

export interface QueryHit extends StoredObject {
  readonly exact: boolean
}

/** Changes for one object since the token, latest state wins; RFC 6578 needs one entry per member URL. */
export interface ObjectChange {
  readonly id: ObjectId
  readonly collection: CollectionId
  readonly name: string
  readonly modseq: SyncToken
  /** JMAP `created` when greater than the `since` token. */
  readonly createdToken: SyncToken
  readonly removed: boolean
}

export interface CollectionChange {
  readonly id: CollectionId
  readonly kind: CollectionKind
  readonly modseq: SyncToken
  readonly createdToken: SyncToken
  readonly removed: boolean
}

export type GroupwareChanges =
  | {
      readonly status: 'ok'
      readonly objects: readonly ObjectChange[]
      readonly collections: readonly CollectionChange[]
      /** Resume point: the highest modseq included. Equal to the account's token when `more` is false. */
      readonly token: SyncToken
      readonly more: boolean
    }
  /** `since` is older than the trimmed log, or than the collection: full resync (RFC 6578 valid-sync-token, JMAP cannotCalculateChanges). */
  | { readonly status: 'expired'; readonly token: SyncToken }

/** "Account X's groupware changed up to `token`": subscribers pull details with `changesSince`. */
export interface GroupwareBeacon {
  readonly account: AccountId
  readonly token: SyncToken
  readonly kinds: readonly CollectionKind[]
}

/**
 * One account's calendars and address books (09 §4). Objects are stored byte-exact with the codec's `ParsedObject`.
 * Every write is one atomic commit, answered only after it, and returns the new token. Every method rejects with
 * `GroupwareError`; reads stop on `signal`.
 *
 * UIDs are unique per address book (RFC 6352 §6.3.2.1), and per account for calendars: RFC 6638 §3.2.4.1 requires it
 * of scheduling objects and JMAP Calendars §1.4.1 of every event. A conflicting write throws `UidConflictError`.
 */
export interface GroupwareStore {
  readonly account: AccountId
  collections(kind: CollectionKind, signal?: Cancellable): Promise<readonly Collection[]>
  /** Throws `GW_NO_COLLECTION`. */
  collection(id: CollectionId, signal?: Cancellable): Promise<Collection>
  collectionByName(kind: CollectionKind, name: string, signal?: Cancellable): Promise<Collection | null>
  /** Throws `GW_EXISTS` when the name is taken, `GW_LIMIT` past the collection limit. */
  createCollection(spec: CollectionSpec, origin: GroupwareOrigin, signal?: Cancellable): Promise<Collection>
  updateCollection(
    id: CollectionId,
    patch: CollectionPatch,
    origin: GroupwareOrigin,
    signal?: Cancellable,
  ): Promise<Collection>
  /** Removes it with its objects, leaving tombstones. The inbox and the last calendar are `GW_FORBIDDEN`. */
  deleteCollection(id: CollectionId, origin: GroupwareOrigin, signal?: Cancellable): Promise<SyncToken>
  /** Creates or replaces `name`. `parsed.kind` must match the collection's kind. */
  put(
    collection: CollectionId,
    name: string,
    bytes: Uint8Array,
    parsed: ParsedObject,
    opts: PutOptions,
    signal?: Cancellable,
  ): Promise<PutResult>
  /** Pages of objects in name order; `names` null = the whole collection. Missing names are skipped. */
  get(
    collection: CollectionId,
    names: readonly string[] | null,
    fields: ObjectFields,
    signal?: Cancellable,
  ): AsyncIterable<readonly StoredObject[]>
  /** JMAP `/get`; missing ids are skipped. */
  getById(ids: readonly ObjectId[], fields: ObjectFields, signal?: Cancellable): Promise<readonly StoredObject[]>
  delete(
    collection: CollectionId,
    name: string,
    precondition: Precondition,
    origin: GroupwareOrigin,
    signal?: Cancellable,
  ): Promise<SyncToken>
  /**
   * WebDAV MOVE and JMAP `calendarIds`/`addressBookIds` changes: same kind, the object keeps its id. `overwrite` false
   * fails with `GW_PRECONDITION` when the target exists (RFC 4918 §10.6 Overwrite: F).
   */
  move(
    from: CollectionId,
    name: string,
    to: CollectionId,
    toName: string,
    opts: { readonly precondition: Precondition; readonly overwrite: boolean; readonly origin: GroupwareOrigin },
    signal?: Cancellable,
  ): Promise<PutResult>
  query(q: GroupwareQuery, fields: ObjectFields, signal?: Cancellable): AsyncIterable<readonly QueryHit[]>
  /**
   * Changes after `since`, oldest first, at most `limit` objects. `since` null: everything (initial sync). A scope of a
   * collection gives its objects; a kind gives every collection of that kind and the collection changes themselves.
   */
  changesSince(
    scope: { readonly collection: CollectionId } | { readonly kind: CollectionKind },
    since: SyncToken | null,
    limit: number,
    signal?: Cancellable,
  ): Promise<GroupwareChanges>
  /** The account's current token. */
  token(signal?: Cancellable): Promise<SyncToken>
  /** Beacons after commit, at-least-once, may coalesce. Unsubscribes on `signal` or the returned function. */
  watch(listener: (beacon: GroupwareBeacon) => void, signal?: Cancellable): () => void
  close(): Promise<void>
}

/** Opens accounts. One per process, like `StoreService`. */
export interface GroupwareService {
  /**
   * The first open of an account creates its default calendar (`name` "default", VEVENT+VTODO), default address book
   * ("default") and scheduling inbox ("inbox"). Deleted defaults are not re-created.
   */
  open(account: AccountId, signal?: Cancellable): Promise<GroupwareStore>
  deleteAccount(account: AccountId, signal?: Cancellable): Promise<void>
  /** Re-derives every index from the stored bytes and checks tokens; `haraka store verify` runs it. */
  verify(account: AccountId | null, signal?: Cancellable): Promise<GroupwareVerifyReport>
  close(): Promise<void>
}

export interface GroupwareVerifyReport {
  readonly accounts: number
  readonly objects: number
  readonly problems: readonly { readonly account: AccountId; readonly problem: string }[]
}

export const groupwareServiceRef = createServiceRef<GroupwareService>('groupware.service')
