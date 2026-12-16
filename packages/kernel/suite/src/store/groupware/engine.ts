import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  type CalendarComponent,
  type Collection,
  type CollectionChange,
  type CollectionId,
  type CollectionKind,
  type CollectionPatch,
  type CollectionSpec,
  type Etag,
  etagOf,
  GroupwareError,
  type GroupwareChanges,
  type GroupwareQuery,
  type ObjectChange,
  type ObjectFields,
  type ObjectId,
  type ParsedObject,
  type PutOptions,
  type PutResult,
  type Precondition,
  type QueryHit,
  type ScheduleTag,
  type StoredObject,
  type SyncToken,
  type TimeZoneId,
  UidConflictError,
} from '#groupware'
import type { CollectionRow, GroupwareChangeRow, ObjectRow } from '../core/groupware-tables.ts'
import type { AclEntry } from '../model.ts'
import { matchObject } from './match.ts'
import { type Step, tables as t } from './steps.ts'

export interface GroupwareLimits {
  /** CALDAV:/CARDDAV:max-resource-size, bytes. */
  readonly maxResourceSize: number
  /** Calendars plus address books (the scheduling inbox included). */
  readonly maxCollections: number
  readonly maxObjectsPerCollection: number
}

/** `dav.ini [limits]` defaults. */
export const DEFAULT_GROUPWARE_LIMITS: GroupwareLimits = {
  maxResourceSize: 10 * 1024 * 1024,
  maxCollections: 100,
  maxObjectsPerCollection: 100_000,
}

/** What one write may use: the limits, and the bytes the account's groupware data may occupy (null: no quota). */
export interface WriteLimits extends GroupwareLimits {
  readonly storage: number | null
}

/** The display names and zone of the collections the first `open` creates. */
export interface GroupwareDefaults {
  readonly calendarName: string
  readonly addressBookName: string
  readonly timeZone: TimeZoneId | null
}

export const DEFAULT_GROUPWARE_DEFAULTS: GroupwareDefaults = {
  calendarName: 'Calendar',
  addressBookName: 'Contacts',
  timeZone: null,
}

export type EnginePutOptions = Omit<PutOptions, 'origin'>

export interface EngineMoveOptions {
  /** On the object moved. */
  readonly precondition: Precondition
  readonly overwrite: boolean
  /** On the object at the destination, which an overwrite replaces. */
  readonly target?: Precondition
}

/**
 * One write of `GroupwareEngine.putSharing`. `value` replaces the row (null removes it). `acl` sets one entry of the
 * row's `AclEntry` list and `patch` spreads into the row's object, both read inside the commit, so concurrent writes
 * to one row all land (an emptied ACL removes the row).
 */
export type SharingRowWrite =
  | { readonly key: string; readonly value: string | null }
  | { readonly key: string; readonly acl: { readonly identifier: string; readonly rights: string | null } }
  | { readonly key: string; readonly patch: object }

export interface GroupwareEngineOptions {
  /** Opaque collection, object and Schedule-Tag values; random by default so restored ids never collide with new ones. */
  readonly newId?: (kind: 'collection' | 'object' | 'schedule') => string
}

export interface Page<T, C> {
  readonly items: T[]
  /** Resume after this; null at the end. */
  readonly last: C | null
}

const PREFIX = { collection: 'C', object: 'O', schedule: 'S' } as const
const randomId = (kind: 'collection' | 'object' | 'schedule') =>
  `${PREFIX[kind]}${randomBytes(12).toString('base64url')}`

const ALL_COMPONENTS: readonly CalendarComponent[] = ['VEVENT', 'VTODO', 'VJOURNAL', 'VFREEBUSY']
const AVAILABILITY = ['all', 'attending', 'none'] as const
/** RFC 6638 §2.1–2.2: the scheduling inbox and outbox URLs in a calendar home. */
const RESERVED = new Set(['inbox', 'outbox'])
const CHUNK = 512
const MAX = Number.MAX_SAFE_INTEGER
const MAX_TOKEN = 2n ** 63n - 1n

const fail = (code: GroupwareError['code'], message: string) => new GroupwareError(code, message)

/** A URL segment D8 can carry: not empty, `.` or `..`, no `/` and no control characters. */
function checkName(name: string): void {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
  if (!name || name === '.' || name === '..' || name.length > 255 || /[/\u0000-\u001f\u007f]/.test(name))
    throw fail('GW_FORBIDDEN', `invalid name ${JSON.stringify(name)}`)
}

function checkComponents(components: readonly CalendarComponent[]): CalendarComponent[] {
  const set = [...new Set(components)]
  if (!set.length || set.some((c) => !ALL_COMPONENTS.includes(c)))
    throw fail('GW_UNSUPPORTED', `unsupported component set ${JSON.stringify(components)}`)
  return set
}

function checkSortOrder(n: number): number {
  if (!Number.isSafeInteger(n) || n < 0) throw fail('GW_INVALID_DATA', 'sortOrder must be an unsigned integer')
  return n
}

function checkAvailability(v: string): Collection['includeInAvailability'] {
  if (!(AVAILABILITY as readonly string[]).includes(v)) throw fail('GW_INVALID_DATA', `includeInAvailability ${v}`)
  return v as Collection['includeInAvailability']
}

/** WebDAV dead properties of one collection (or of one sharee's copy), and their bytes: no storage quota counts them. */
export const MAX_DEAD_PROPERTIES = 100
export const MAX_DEAD_PROPERTY_BYTES = 64 * 1024

export function checkDeadProperties(dead: { readonly [clark: string]: string }): void {
  let count = 0
  let bytes = 0
  for (const [name, value] of Object.entries(dead)) {
    count++
    bytes += Buffer.byteLength(name) + Buffer.byteLength(value)
  }
  if (count > MAX_DEAD_PROPERTIES || bytes > MAX_DEAD_PROPERTY_BYTES)
    throw fail('GW_LIMIT', `at most ${MAX_DEAD_PROPERTIES} dead properties of ${MAX_DEAD_PROPERTY_BYTES} bytes`)
}

/** RFC 9110 §13.2: conditions on the current state; a failed one is 412 whatever else is wrong. */
export function checkPrecondition(
  existing: { readonly etag: Etag; readonly scheduleTag: ScheduleTag | null } | undefined,
  pre: Precondition,
  ifScheduleTagMatch: ScheduleTag | undefined,
): void {
  const ok =
    pre.type === 'none' ||
    (pre.type === 'absent'
      ? !existing
      : existing !== undefined && (pre.type === 'exists' || existing.etag === pre.etag))
  if (!ok) throw fail('GW_PRECONDITION', `precondition ${pre.type} failed`)
  if (ifScheduleTagMatch !== undefined && existing?.scheduleTag !== ifScheduleTagMatch)
    throw fail('GW_PRECONDITION', 'Schedule-Tag does not match')
}

/** A row as the caller asked for it; bytes are copied so no caller can change a stored row. */
export function storedObject(row: ObjectRow, fields: ObjectFields): StoredObject {
  return {
    id: row.id,
    collection: row.collection,
    name: row.name,
    etag: row.etag,
    scheduleTag: row.scheduleTag,
    contentType: row.contentType,
    size: row.data.byteLength,
    modseq: row.modseq,
    createdToken: row.createdToken,
    ...(fields.data ? { data: row.data.slice() } : {}),
    ...(fields.parsed ? { parsed: row.parsed } : {}),
  }
}

const byOrder = (a: CollectionRow, b: CollectionRow) => a.sortOrder - b.sortOrder || (a.name < b.name ? -1 : 1)

/**
 * The groupware store semantics (09 §4) as steps over `GroupwareTables`: one account, every write one atomic
 * unit labelled with one freshly allocated token. Validation happens before the first write; the runner's atomic
 * unit undoes the rest if anything throws.
 */
export class GroupwareEngine {
  readonly #newId: (kind: 'collection' | 'object' | 'schedule') => string

  constructor(opts: GroupwareEngineOptions = {}) {
    this.#newId = opts.newId ?? randomId
  }

  *#allocate(): Step<SyncToken> {
    const acc = yield* t.account()
    const token = acc.token + 1n
    yield* t.setAccount({ ...acc, token })
    return token
  }

  *#storage(delta: number): Step<void> {
    if (!delta) return
    const acc = yield* t.account()
    yield* t.setAccount({ ...acc, storage: acc.storage + delta })
  }

  *#collection(id: CollectionId): Step<CollectionRow> {
    const row = yield* t.collection(id)
    if (!row) throw fail('GW_NO_COLLECTION', `collection ${id} does not exist`)
    return row
  }

  *#logCollection(row: CollectionRow, token: SyncToken, removed: boolean): Step<void> {
    yield* t.addChange({
      token,
      kind: row.kind,
      collection: row.id,
      object: null,
      name: null,
      createdToken: row.createdToken,
      removed,
    })
  }

  *#logObject(row: ObjectRow, kind: CollectionKind, token: SyncToken, removed: boolean): Step<void> {
    yield* t.addChange({
      token,
      kind,
      collection: row.collection,
      object: row.id,
      name: row.name,
      createdToken: row.createdToken,
      removed,
    })
  }

  #newCollection(spec: CollectionSpec, role: Collection['role'], token: SyncToken): CollectionRow {
    const calendar = spec.kind === 'calendar'
    checkDeadProperties({ ...spec.deadProperties })
    return {
      id: this.#newId('collection') as CollectionId,
      kind: spec.kind,
      role,
      name: spec.name,
      displayName: spec.displayName ?? spec.name,
      description: spec.description ?? null,
      color: spec.color ?? null,
      sortOrder: checkSortOrder(spec.sortOrder ?? 0),
      isSubscribed: true,
      isVisible: true,
      timeZone: spec.timeZone ?? null,
      components: calendar ? checkComponents(spec.components ?? ['VEVENT', 'VTODO']) : [],
      includeInAvailability: checkAvailability(spec.includeInAvailability ?? (calendar ? 'all' : 'none')),
      defaultAlertsWithTime: null,
      defaultAlertsWithoutTime: null,
      deadProperties: { ...spec.deadProperties },
      syncToken: token,
      createdToken: token,
    }
  }

  /** The first open creates the default calendar, address book and scheduling inbox, once. True if it did. */
  *seed(defaults: GroupwareDefaults): Step<boolean> {
    const acc = yield* t.account()
    if (acc.seeded) return false
    const token = yield* this.#allocate()
    const rows = [
      this.#newCollection(
        { kind: 'calendar', name: 'default', displayName: defaults.calendarName, timeZone: defaults.timeZone },
        'default',
        token,
      ),
      this.#newCollection(
        { kind: 'addressbook', name: 'default', displayName: defaults.addressBookName },
        'default',
        token,
      ),
      this.#newCollection(
        {
          kind: 'calendar',
          name: 'inbox',
          displayName: 'Inbox',
          components: ALL_COMPONENTS,
          includeInAvailability: 'none',
        },
        'inbox',
        token,
      ),
    ]
    for (const row of rows) {
      yield* t.putCollection(row)
      yield* this.#logCollection(row, token, false)
    }
    yield* t.setAccount({ ...(yield* t.account()), seeded: true })
    return true
  }

  *collections(kind: CollectionKind): Step<Collection[]> {
    return (yield* t.collections(kind)).toSorted(byOrder)
  }

  collection(id: CollectionId): Step<Collection> {
    return this.#collection(id)
  }

  *collectionByName(kind: CollectionKind, name: string): Step<Collection | null> {
    return (yield* t.collectionByName(kind, name)) ?? null
  }

  *createCollection(spec: CollectionSpec, limits: WriteLimits): Step<Collection> {
    checkName(spec.name)
    if (spec.kind === 'calendar' && RESERVED.has(spec.name) && spec.name !== 'inbox')
      throw fail('GW_FORBIDDEN', `${spec.name} is reserved`)
    if (yield* t.collectionByName(spec.kind, spec.name)) throw fail('GW_EXISTS', `${spec.kind} ${spec.name} exists`)
    const count = (yield* t.collections('calendar')).length + (yield* t.collections('addressbook')).length
    if (count >= limits.maxCollections) throw fail('GW_LIMIT', `at most ${limits.maxCollections} collections`)
    // validate before the token is taken
    this.#newCollection(spec, null, 0n)
    const row = this.#newCollection(spec, null, yield* this.#allocate())
    yield* t.putCollection(row)
    yield* this.#logCollection(row, row.createdToken, false)
    return row
  }

  *updateCollection(id: CollectionId, patch: CollectionPatch): Step<Collection> {
    const row = yield* this.#collection(id)
    if (patch.role === 'default' && row.role === 'inbox') throw fail('GW_FORBIDDEN', 'the inbox cannot be the default')
    const dead: Record<string, string> = { ...row.deadProperties }
    for (const [k, v] of Object.entries(patch.deadProperties ?? {})) {
      if (v === null) delete dead[k]
      else dead[k] = v
    }
    checkDeadProperties(dead)
    const next: CollectionRow = {
      ...row,
      ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.color !== undefined ? { color: patch.color } : {}),
      ...(patch.sortOrder !== undefined ? { sortOrder: checkSortOrder(patch.sortOrder) } : {}),
      ...(patch.isSubscribed !== undefined ? { isSubscribed: patch.isSubscribed } : {}),
      ...(patch.isVisible !== undefined ? { isVisible: patch.isVisible } : {}),
      ...(patch.timeZone !== undefined ? { timeZone: patch.timeZone } : {}),
      ...(patch.components !== undefined && row.kind === 'calendar'
        ? { components: checkComponents(patch.components) }
        : {}),
      ...(patch.includeInAvailability !== undefined
        ? { includeInAvailability: checkAvailability(patch.includeInAvailability) }
        : {}),
      ...(patch.defaultAlertsWithTime !== undefined ? { defaultAlertsWithTime: patch.defaultAlertsWithTime } : {}),
      ...(patch.defaultAlertsWithoutTime !== undefined
        ? { defaultAlertsWithoutTime: patch.defaultAlertsWithoutTime }
        : {}),
      ...(patch.role ? { role: patch.role } : {}),
      deadProperties: dead,
    }
    if (isDeepStrictEqual(next, row)) return row
    const token = yield* this.#allocate()
    if (next.role === 'default' && row.role !== 'default')
      for (const other of yield* t.collections(row.kind))
        if (other.role === 'default') {
          yield* t.putCollection({ ...other, role: null, syncToken: token })
          yield* this.#logCollection(other, token, false)
        }
    const saved = { ...next, syncToken: token }
    yield* t.putCollection(saved)
    yield* this.#logCollection(saved, token, false)
    return saved
  }

  /** `ifToken`: the collection's token the caller read; a write since then fails it with `GW_PRECONDITION`. */
  *deleteCollection(id: CollectionId, ifToken: SyncToken | null = null): Step<SyncToken> {
    const row = yield* this.#collection(id)
    if (ifToken !== null && row.syncToken !== ifToken) throw fail('GW_PRECONDITION', `collection ${id} has changed`)
    if (row.role === 'inbox') throw fail('GW_FORBIDDEN', 'the scheduling inbox cannot be deleted')
    const others = (yield* t.collections(row.kind)).filter((c) => c.id !== id && c.role !== 'inbox')
    if (row.kind === 'calendar' && !others.length) throw fail('GW_FORBIDDEN', 'the last calendar cannot be deleted')
    const token = yield* this.#allocate()
    let freed = 0
    let after = ''
    for (;;) {
      const page = yield* t.objects(id, null, after, CHUNK)
      for (const o of page) {
        freed += o.data.byteLength
        yield* this.#logObject(o, row.kind, token, true)
      }
      if (page.length < CHUNK) break
      after = (page.at(-1) as ObjectRow).name
    }
    yield* t.removeCollection(id)
    yield* this.#storage(-freed)
    yield* this.#logCollection(row, token, true)
    const heir = others.toSorted(byOrder)[0]
    if (row.role === 'default' && heir) {
      yield* t.putCollection({ ...heir, role: 'default', syncToken: token })
      yield* this.#logCollection(heir, token, false)
    }
    return token
  }

  /** RFC 6352 §6.3.2.1 per address book; RFC 6638 §3.2.4.1 / JMAP Calendars §1.4.1 per account, inbox aside. */
  *#checkUid(target: CollectionRow, uid: string, replaced: readonly ObjectId[]): Step<void> {
    if (target.role === 'inbox') return
    const scope =
      target.kind === 'addressbook'
        ? [target.id]
        : (yield* t.collections('calendar')).filter((c) => c.role !== 'inbox').map((c) => c.id)
    const clash = (yield* t.objectsByUid(scope, uid)).find((o) => !replaced.includes(o.id))
    if (clash) throw new UidConflictError(uid, { collection: clash.collection, name: clash.name, id: clash.id })
  }

  #checkContent(coll: CollectionRow, parsed: ParsedObject): void {
    if (parsed.kind !== coll.kind) throw fail('GW_UNSUPPORTED', `a ${parsed.kind} object in a ${coll.kind}`)
    if (parsed.kind === 'calendar' && !coll.components.includes(parsed.index.component))
      throw fail('GW_UNSUPPORTED', `${parsed.index.component} is not supported by ${coll.name}`)
  }

  *#checkQuota(limits: WriteLimits, growth: number): Step<void> {
    if (limits.storage === null || growth <= 0) return
    const acc = yield* t.account()
    if (acc.storage + growth > limits.storage) throw fail('GW_OVER_QUOTA', 'over the storage quota')
  }

  *put(
    collection: CollectionId,
    name: string,
    bytes: Uint8Array,
    parsed: ParsedObject,
    opts: EnginePutOptions,
    limits: WriteLimits,
  ): Step<PutResult> {
    const coll = yield* this.#collection(collection)
    const [existing] = yield* t.objects(collection, [name], '', 1)
    checkPrecondition(existing, opts.precondition, opts.ifScheduleTagMatch)
    checkName(name)
    this.#checkContent(coll, parsed)
    if (bytes.byteLength > limits.maxResourceSize)
      throw fail('GW_TOO_BIG', `${bytes.byteLength} bytes is over ${limits.maxResourceSize}`)
    yield* this.#checkUid(coll, parsed.index.uid, existing ? [existing.id] : [])
    if (!existing && (yield* t.objectCount(collection)) >= limits.maxObjectsPerCollection)
      throw fail('GW_LIMIT', `at most ${limits.maxObjectsPerCollection} objects in a collection`)
    const growth = bytes.byteLength - (existing?.data.byteLength ?? 0)
    yield* this.#checkQuota(limits, growth)
    const scheduling = parsed.kind === 'calendar' && parsed.index.scheduling
    const scheduleTag =
      opts.scheduleTag !== undefined
        ? opts.scheduleTag
        : scheduling
          ? (existing?.scheduleTag ?? (this.#newId('schedule') as ScheduleTag))
          : null
    const token = yield* this.#allocate()
    const row: ObjectRow = {
      id: existing?.id ?? (this.#newId('object') as ObjectId),
      collection,
      name,
      uid: parsed.index.uid,
      etag: etagOf(bytes),
      scheduleTag,
      contentType: opts.contentType,
      data: bytes.slice(),
      parsed,
      modseq: token,
      createdToken: existing?.createdToken ?? token,
    }
    yield* t.putObject(row)
    yield* t.putCollection({ ...coll, syncToken: token })
    yield* this.#logObject(row, coll.kind, token, false)
    yield* this.#storage(growth)
    return { id: row.id, etag: row.etag, scheduleTag, created: !existing, token }
  }

  *sharingRows(prefix: string): Step<{ readonly key: string; readonly value: string }[]> {
    return yield* t.sharingRows(prefix)
  }

  /**
   * Writes sharing rows (`AccountSharingDriver`) in one commit. `touch` names the collections whose sync token moves
   * (an ACL or a sharee's own values changed) and the objects whose modseq moves (a sharee's per-user event data), so
   * JMAP state, DAV sync and getctag see the change. Returns the commit's token, or the current one when nothing is
   * touched.
   */
  *putSharing(
    rows: readonly SharingRowWrite[],
    touch: { readonly collections: readonly CollectionId[]; readonly objects: readonly ObjectId[] },
  ): Step<SyncToken> {
    const collections: CollectionRow[] = []
    for (const id of touch.collections) collections.push(yield* this.#collection(id))
    const objects = yield* t.objectsById(touch.objects)
    if (objects.length < new Set(touch.objects).size) throw fail('GW_NO_OBJECT', 'object does not exist')
    for (const r of rows) yield* t.putSharingRow(r.key, 'value' in r ? r.value : yield* this.#merged(r))
    if (!collections.length && !objects.length) return (yield* t.account()).token
    const token = yield* this.#allocate()
    for (const c of collections) {
      yield* t.putCollection({ ...c, syncToken: token })
      yield* this.#logCollection(c, token, false)
    }
    for (const o of objects) {
      const coll = yield* this.#collection(o.collection)
      yield* t.putObject({ ...o, modseq: token })
      yield* t.putCollection({ ...coll, syncToken: token })
      yield* this.#logObject(o, coll.kind, token, false)
    }
    return token
  }

  /** The row `r` merges into, as it stands in this commit. */
  *#merged(r: Exclude<SharingRowWrite, { readonly value: unknown }>): Step<string | null> {
    const stored = (yield* t.sharingRows(r.key)).find((row) => row.key === r.key)?.value
    if ('patch' in r) return JSON.stringify({ ...(stored && JSON.parse(stored)), ...r.patch })
    const entries = (stored ? (JSON.parse(stored) as AclEntry[]) : []).filter((e) => e.identifier !== r.acl.identifier)
    if (r.acl.rights !== null) entries.push({ identifier: r.acl.identifier, rights: r.acl.rights })
    entries.sort((a, b) => (a.identifier < b.identifier ? -1 : 1))
    return entries.length ? JSON.stringify(entries) : null
  }

  *getPage(
    collection: CollectionId,
    names: readonly string[] | null,
    fields: ObjectFields,
    after: string,
    limit: number,
  ): Step<Page<StoredObject, string>> {
    yield* this.#collection(collection)
    const rows = yield* t.objects(collection, names, after, limit)
    return {
      items: rows.map((r) => storedObject(r, fields)),
      last: rows.length < limit ? null : (rows.at(-1) as ObjectRow).name,
    }
  }

  *getById(ids: readonly ObjectId[], fields: ObjectFields): Step<StoredObject[]> {
    const unique = [...new Set(ids)]
    const found = new Map((yield* t.objectsById(unique)).map((r) => [r.id, r]))
    return unique.flatMap((id) => {
      const row = found.get(id)
      return row ? [storedObject(row, fields)] : []
    })
  }

  *delete(collection: CollectionId, name: string, precondition: Precondition): Step<SyncToken> {
    const coll = yield* this.#collection(collection)
    const [existing] = yield* t.objects(collection, [name], '', 1)
    if (!existing && (precondition.type === 'none' || precondition.type === 'absent'))
      throw fail('GW_NO_OBJECT', `${name} does not exist`)
    checkPrecondition(existing, precondition, undefined)
    const row = existing as ObjectRow
    const token = yield* this.#allocate()
    yield* t.removeObject(collection, name)
    yield* t.putCollection({ ...coll, syncToken: token })
    yield* this.#logObject(row, coll.kind, token, true)
    yield* this.#storage(-row.data.byteLength)
    return token
  }

  *move(
    from: CollectionId,
    name: string,
    to: CollectionId,
    toName: string,
    opts: EngineMoveOptions,
    limits: WriteLimits,
  ): Step<PutResult> {
    const src = yield* this.#collection(from)
    const dst = yield* this.#collection(to)
    const [row] = yield* t.objects(from, [name], '', 1)
    if (!row && (opts.precondition.type === 'none' || opts.precondition.type === 'absent'))
      throw fail('GW_NO_OBJECT', `${name} does not exist`)
    checkPrecondition(row, opts.precondition, undefined)
    const moving = row as ObjectRow
    if (from === to && name === toName) throw fail('GW_FORBIDDEN', 'source and destination are the same')
    if (src.kind !== dst.kind) throw fail('GW_FORBIDDEN', `cannot move a ${src.kind} object into a ${dst.kind}`)
    checkName(toName)
    this.#checkContent(dst, moving.parsed)
    const [target] = yield* t.objects(to, [toName], '', 1)
    if (target && !opts.overwrite) throw fail('GW_PRECONDITION', `${toName} exists`)
    if (opts.target) checkPrecondition(target, opts.target, undefined)
    yield* this.#checkUid(dst, moving.uid, target ? [moving.id, target.id] : [moving.id])
    if (!target && from !== to && (yield* t.objectCount(to)) >= limits.maxObjectsPerCollection)
      throw fail('GW_LIMIT', `at most ${limits.maxObjectsPerCollection} objects in a collection`)
    const token = yield* this.#allocate()
    if (target) {
      yield* t.removeObject(to, toName)
      yield* this.#logObject(target, dst.kind, token, true)
      yield* this.#storage(-target.data.byteLength)
    }
    yield* t.removeObject(from, name)
    yield* this.#logObject(moving, src.kind, token, true)
    const moved: ObjectRow = { ...moving, collection: to, name: toName, modseq: token }
    yield* t.putObject(moved)
    yield* this.#logObject(moved, dst.kind, token, false)
    yield* t.putCollection({ ...((yield* t.collection(from)) as CollectionRow), syncToken: token })
    if (to !== from) yield* t.putCollection({ ...dst, syncToken: token })
    return { id: moved.id, etag: moved.etag, scheduleTag: moved.scheduleTag, created: !target, token }
  }

  /** The query's scope: its collections (each must exist and be of its kind), or every one of the kind but the inbox. */
  *#scope(q: GroupwareQuery): Step<CollectionId[]> {
    if (q.collections === null) return (yield* t.collections(q.kind)).filter((c) => c.role !== 'inbox').map((c) => c.id)
    for (const id of q.collections) {
      const c = yield* this.#collection(id)
      if (c.kind !== q.kind) throw fail('GW_NO_COLLECTION', `collection ${id} is not a ${q.kind}`)
    }
    return [...new Set(q.collections)]
  }

  *queryPage(
    q: GroupwareQuery,
    fields: ObjectFields,
    after: ObjectId | '',
    limit: number,
  ): Step<Page<QueryHit, ObjectId>> {
    const scope = yield* this.#scope(q)
    const lowered: GroupwareQuery = {
      ...q,
      collections: scope,
      ...(q.text ? { text: q.text.map((s) => s.toLowerCase()) } : {}),
      ...(q.email !== undefined ? { email: q.email.toLowerCase() } : {}),
    }
    const step = yield* t.search(lowered, after, limit)
    const set = new Set(scope)
    const items: QueryHit[] = []
    for (const row of yield* t.objectsById(step.ids)) {
      const m = matchObject(lowered, row, set)
      if (m) items.push({ ...storedObject(row, fields), exact: m.exact })
    }
    items.sort((a, b) => (a.id < b.id ? -1 : 1))
    return { items, last: step.last }
  }

  *changesSince(
    scope: { readonly collection: CollectionId } | { readonly kind: CollectionKind },
    since: SyncToken | null,
    limit: number,
  ): Step<GroupwareChanges> {
    const acc = yield* t.account()
    const coll = 'collection' in scope ? yield* this.#collection(scope.collection) : null
    const kind = coll ? coll.kind : (scope as { kind: CollectionKind }).kind
    if (
      since !== null &&
      (since < acc.trimmedBelow - 1n || since > acc.token || (coll !== null && since < coll.createdToken))
    )
      return { status: 'expired', token: acc.token }
    if (since === null) return yield* this.#snapshot(kind, coll, Math.max(1, limit), acc.token)
    const objects = new Map<string, ObjectChange>()
    const collections = new Map<CollectionId, CollectionChange>()
    const accept = (group: readonly GroupwareChangeRow[]) => {
      const relevant = group.filter((r) => r.kind === kind && (coll === null || r.object !== null))
      const added = new Set(relevant.filter((r) => r.object !== null).map((r) => `${r.collection}\u0000${r.name}`))
      for (const key of objects.keys()) added.delete(key)
      if (objects.size && objects.size + added.size > limit) return false
      for (const r of relevant) {
        if (r.object === null) {
          collections.delete(r.collection)
          collections.set(r.collection, {
            id: r.collection,
            kind: r.kind,
            modseq: r.token,
            createdToken: r.createdToken,
            removed: r.removed,
          })
          continue
        }
        const key = `${r.collection}\u0000${r.name}`
        objects.delete(key)
        objects.set(key, {
          id: r.object,
          collection: r.collection,
          name: r.name as string,
          modseq: r.token,
          createdToken: r.createdToken,
          removed: r.removed,
        })
      }
      return true
    }
    const result = (token: SyncToken, more: boolean): GroupwareChanges => ({
      status: 'ok',
      objects: [...objects.values()],
      collections: [...collections.values()],
      token,
      more,
    })
    let cursor = since
    for (;;) {
      let rows = yield* t.changes(cursor, acc.token, coll?.id ?? null, CHUNK)
      const full = rows.length === CHUNK
      if (full) {
        // a commit split by the chunk is read whole
        const last = (rows.at(-1) as GroupwareChangeRow).token
        rows = [...rows.filter((r) => r.token !== last), ...(yield* t.changes(last - 1n, last, coll?.id ?? null, MAX))]
      }
      let start = 0
      while (start < rows.length) {
        const token = (rows[start] as GroupwareChangeRow).token
        let end = start
        while (end < rows.length && (rows[end] as GroupwareChangeRow).token === token) end++
        if (!accept(rows.slice(start, end))) return result(cursor, true)
        cursor = token
        start = end
      }
      if (!full) return result(acc.token, false)
    }
  }

  /** An initial sync: what exists now, oldest change first; a later page continues from the log. */
  *#snapshot(
    kind: CollectionKind,
    coll: CollectionRow | null,
    limit: number,
    token: SyncToken,
  ): Step<GroupwareChanges> {
    const colls = coll ? [coll] : yield* t.collections(kind)
    const rows = yield* t.objectsByModseq(
      colls.map((c) => c.id),
      0n,
      limit + 1,
    )
    const more = rows.length > limit
    const page = rows.slice(0, limit)
    return {
      status: 'ok',
      objects: page.map((r) => ({
        id: r.id,
        collection: r.collection,
        name: r.name,
        modseq: r.modseq,
        createdToken: r.createdToken,
        removed: false,
      })),
      collections: coll
        ? []
        : colls.map((c) => ({
            id: c.id,
            kind: c.kind,
            modseq: c.syncToken,
            createdToken: c.createdToken,
            removed: false,
          })),
      token: more ? (page.at(-1) as ObjectRow).modseq : token,
      more,
    }
  }

  *token(): Step<SyncToken> {
    return (yield* t.account()).token
  }

  /** Drops change rows below `before` (at most the current token + 1); older tokens then expire. */
  *trimTombstones(before: SyncToken): Step<number> {
    const acc = yield* t.account()
    if (before <= acc.trimmedBelow) return 0
    const bound = before > acc.token + 1n ? acc.token + 1n : before
    const n = yield* t.trimChanges(bound)
    yield* t.setAccount({ ...acc, trimmedBelow: bound })
    return n
  }

  /** The invariants the rows can show: tokens, ETags, the UID rule, the quota counter, the log, the defaults. */
  *verify(): Step<string[]> {
    const problems: string[] = []
    const acc = yield* t.account()
    const colls = [...(yield* t.collections('calendar')), ...(yield* t.collections('addressbook'))]
    let storage = 0
    const calendarUids = new Map<string, string>()
    for (const c of colls) {
      if (c.syncToken > acc.token || c.createdToken > c.syncToken)
        problems.push(`collection-token: ${c.kind} ${c.name} at ${c.syncToken}/${c.createdToken}, account ${acc.token}`)
      const uids = new Map<string, string>()
      let after = ''
      for (;;) {
        const page = yield* t.objects(c.id, null, after, CHUNK)
        for (const o of page) {
          const at = `${c.kind} ${c.name}/${o.name}`
          storage += o.data.byteLength
          if (o.modseq > c.syncToken || o.createdToken > o.modseq)
            problems.push(`object-token: ${at} at ${o.modseq}/${o.createdToken}, collection ${c.syncToken}`)
          if (o.etag !== etagOf(o.data)) problems.push(`etag: ${at}`)
          if (o.parsed.kind !== c.kind) problems.push(`kind: ${at} holds ${o.parsed.kind}`)
          if (o.uid !== o.parsed.index.uid) problems.push(`uid-column: ${at}`)
          if (c.role === 'inbox') continue
          const seen = c.kind === 'calendar' ? calendarUids : uids
          const other = seen.get(o.uid)
          if (other !== undefined) problems.push(`uid-conflict: ${at} and ${other} share ${o.uid}`)
          seen.set(o.uid, at)
        }
        if (page.length < CHUNK) break
        after = (page.at(-1) as ObjectRow).name
      }
    }
    if (storage !== acc.storage) problems.push(`storage: counted ${storage} bytes, stored ${acc.storage}`)
    if (colls.filter((c) => c.role === 'inbox').length > 1) problems.push('roles: more than one scheduling inbox')
    for (const kind of ['calendar', 'addressbook'] as const)
      if (colls.filter((c) => c.kind === kind && c.role === 'default').length > 1)
        problems.push(`roles: more than one default ${kind}`)
    let prev = 0n
    for (const r of yield* t.changes(acc.trimmedBelow - 1n, MAX_TOKEN, null, MAX)) {
      if (r.token < prev) problems.push(`changelog-order: ${r.token} after ${prev}`)
      prev = r.token
    }
    if (prev > acc.token) problems.push(`changelog-above-account: ${prev}`)
    return problems
  }
}
