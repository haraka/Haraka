import { isDeepStrictEqual } from 'node:util'
import type { Cancellable, Rights } from 'haraka/core'
import { hasAnyRight, hasRights, KNOWN_RIGHTS, normalizeRights, SUPPORTED_RIGHTS } from 'haraka/core'
import {
  busyInstances,
  type Collection,
  type CollectionId,
  type CollectionKind,
  type CollectionPatch,
  type FreeBusyType,
  FREEBUSY_MAX_INSTANCES,
  GroupwareError,
  type GroupwareStore,
  type ParsedCalendar,
  type ParsedObject,
  type RecurrenceExpander,
  type SyncToken,
  type TimeZoneId,
} from '#groupware'
import { checkDeadProperties } from '../groupware/engine.ts'
import { toChangeBeacon } from '../groupware/service.ts'
import type { AclEntry } from '../model.ts'
import {
  type AccountSharingDriver,
  type GroupwareView,
  PER_USER_COLLECTION_FIELDS,
  type PerUserCollection,
  type VisibleCollection,
} from './contract.ts'
import { type Ctx, type GrantTarget, onCollection, type Refusals, type SharingCore } from './core.ts'

export const groupwareRefusals: Refusals = {
  hidden: (what) => new GroupwareError('GW_NO_COLLECTION', `${what} does not exist`),
  denied: (what) => new GroupwareError('GW_NO_PERMISSION', what),
  cannot: (what) => new GroupwareError('GW_FORBIDDEN', what),
  limit: (what) => new GroupwareError('GW_LIMIT', what),
}

/** jmap-calendars §4.3: a sharee's copy starts from the owner's name, colour and zone, unsubscribed. */
const SHAREE_DEFAULTS: PerUserCollection = {
  sortOrder: 0,
  isSubscribed: false,
  isVisible: true,
  includeInAvailability: 'none',
  defaultAlertsWithTime: null,
  defaultAlertsWithoutTime: null,
}

const PER_USER = new Set<string>(PER_USER_COLLECTION_FIELDS)

/** Rights that let an actor address one collection: the known ones, and `1` for RSVP. */
const REACHES = `${KNOWN_RIGHTS}1`

/** Rights that open another's groupware: known ones, free/busy (`0`) and RSVP as the owner (`1`). */
export const ACCOUNT_OPENS = `${KNOWN_RIGHTS}01`

/** The actor organizes the event: JMAP mayWriteOwn / the `2` right. */
function organizes(parsed: ParsedObject, emails: readonly string[]): boolean {
  if (parsed.kind !== 'calendar' || parsed.index.organizer === null) return false
  const organizer = parsed.index.organizer.replace(/^mailto:/i, '')
  return emails.some((e) => e.toLowerCase() === organizer)
}

/** A collection as a grant target: ACL writes and auto-subscription move its sync token and wake its watchers. */
export function collectionTarget(
  core: SharingCore,
  ctx: Ctx,
  sd: AccountSharingDriver,
  c: Collection,
  acl: readonly AclEntry[],
): GrantTarget {
  const publish = (token: SyncToken) =>
    core.notifier.publish(toChangeBeacon({ account: ctx.account, token, kinds: [c.kind] }))
  return {
    kind: c.kind,
    object: c.id,
    name: c.displayName,
    acl,
    async write(entry) {
      await publish(await sd.setCollectionAcl(c.id, entry))
    },
    async subscribe(grantee) {
      await publish(await sd.setPerUserCollection(grantee, c.id, { isSubscribed: true }))
    },
  }
}

/** Event properties each sharee keeps for itself (jmap-calendars §5.4) and the timestamps an RSVP rewrites. */
const PER_USER_EVENT = ['alerts', 'useDefaultAlerts', 'keywords', 'color', 'freeBusyStatus', 'updated'] as const
/** What an attendee's reply changes on its own participant (RFC 5546 §3.2.3 REPLY: PARTSTAT, DTSTAMP). */
const REPLY_FIELDS = ['participationStatus', 'scheduleUpdated', 'scheduleSequence', 'sentBy', 'expectReply'] as const

type Json = { readonly [key: string]: unknown }

const omit = (o: Json, keys: readonly string[]): Json =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)))

/** An event without what an RSVP by one of `addresses` may change: its participation fields and per-user parts. */
function withoutReply(event: Json, addresses: ReadonlySet<string>): Json {
  const replying = (p: unknown) =>
    addresses.has(
      String((p as Json).calendarAddress)
        .replace(/^mailto:/i, '')
        .toLowerCase(),
    )
  const all = Object.entries((event.participants ?? {}) as Json)
  const replyIds = new Set(all.filter(([, p]) => replying(p)).map(([id]) => id))
  const participants = Object.fromEntries(
    all.map(([id, p]) => [id, replyIds.has(id) ? omit(p as Json, REPLY_FIELDS) : p]),
  )
  // an override patches one participant field by path: `participants/<id>/<field>`
  const replyPath = (key: string) => {
    const [head, id, field] = key.split('/')
    return (
      head === 'participants' &&
      replyIds.has(id as string) &&
      (REPLY_FIELDS as readonly string[]).includes(field as string)
    )
  }
  const overrides = Object.fromEntries(
    Object.entries((event.recurrenceOverrides ?? {}) as Json).map(([rid, patch]) => [
      rid,
      Object.fromEntries(
        Object.entries(patch as Json).filter(
          ([key]) => !PER_USER_EVENT.some((k) => key === k || key.startsWith(`${k}/`)) && !replyPath(key),
        ),
      ),
    ]),
  )
  return { ...omit(event, [...PER_USER_EVENT, 'participants', 'recurrenceOverrides']), participants, overrides }
}

/**
 * RFC 5546 REPLY through a delegate (`1`, JMAP mayRSVP): `next` changes nothing of `before` but the participation of
 * the attendees at `addresses` and per-user parts.
 */
export function onlyReplies(before: ParsedObject, next: ParsedObject, addresses: readonly string[]): boolean {
  if (before.kind !== 'calendar' || next.kind !== 'calendar') return false
  const who = new Set(addresses.map((a) => a.toLowerCase()))
  const events = (p: ParsedCalendar) => p.events.map((e) => withoutReply(e as unknown as Json, who))
  // the index window (and the instances and alarms inside it) depends on when the bytes were parsed, not on them
  const index = ({ index: { window: _w, instances: _i, alarms: _a, ...content } }: ParsedCalendar) => content
  return isDeepStrictEqual(events(before), events(next)) && isDeepStrictEqual(index(before), index(next))
}

/** One account's calendars and address books through the actor's rights (docs/reference/sharing.md §1, §3). */
export function groupwareView(
  core: SharingCore,
  ctx: Ctx,
  inner: GroupwareStore,
  sd: AccountSharingDriver,
  expander: RecurrenceExpander | undefined,
): GroupwareView {
  const refuse = groupwareRefusals
  const { isOwner } = ctx
  const principal = ctx.actor.principal
  const shares = async (signal?: Cancellable) => {
    await core.refresh(ctx, signal)
    return (await sd.shares(signal)).shares
  }

  const publish = async (token: SyncToken, kind: CollectionKind) => {
    await core.notifier.publish(toChangeBeacon({ account: ctx.account, token, kinds: [kind] }))
    return token
  }

  const rightsOf = async (c: Collection, signal?: Cancellable): Promise<Rights> => {
    if (isOwner) return SUPPORTED_RIGHTS[c.kind]
    await core.refresh(ctx, signal)
    // the scheduling inbox is account-level: the calendar template opens it (DESIGN §2)
    if (c.role === 'inbox') return core.template('calendar', await shares(signal), ctx)
    return core.rights(c.kind, await sd.collectionAcl(c.id, signal), ctx)
  }

  const need = async (id: CollectionId, letters: Rights, signal?: Cancellable) => {
    const c = await inner.collection(id, signal)
    const rights = await rightsOf(c, signal)
    if (!hasAnyRight(rights, KNOWN_RIGHTS)) throw refuse.hidden(`collection ${id}`)
    if (!hasRights(rights, letters)) throw refuse.denied(`collection ${id} needs ${letters}`)
    return { collection: c, rights }
  }

  const visible = async (
    c: Collection,
    rights: Rights,
    mine: ReadonlyMap<CollectionId, PerUserCollection>,
    signal?: Cancellable,
  ): Promise<VisibleCollection> => {
    const acl = rights.includes('a')
      ? (await sd.collectionAcl(c.id, signal)).map((e) => ({
          identifier: e.identifier,
          rights: normalizeRights(c.kind, e.rights),
        }))
      : null
    if (isOwner) return { ...c, myRights: rights, acl }
    const own = mine.get(c.id)
    const deadProperties = { ...c.deadProperties, ...own?.deadProperties }
    return { ...c, ...SHAREE_DEFAULTS, ...own, deadProperties, myRights: rights, acl } as VisibleCollection
  }

  const mine = async (signal?: Cancellable) =>
    isOwner ? new Map<CollectionId, PerUserCollection>() : await sd.perUserCollections(principal, signal)

  const target = (c: Collection, acl: readonly AclEntry[]) => collectionTarget(core, ctx, sd, c, acl)

  /** The busy instances of one object; past FREEBUSY_MAX_INSTANCES in the range, busy for the whole range. */
  const busyOf = (parsed: ParsedCalendar, range: { start: number; end: number }, zone: TimeZoneId | null) => {
    try {
      return [...busyInstances(parsed, range, zone, expander, FREEBUSY_MAX_INSTANCES)]
    } catch (err) {
      if (err instanceof GroupwareError && err.code === 'GW_LIMIT')
        return [{ start: range.start, end: range.end, freeBusy: 'BUSY' as const }]
      throw err
    }
  }

  /** Rule 2 for account-level calls: an actor who knows nothing in the account is told it does not exist. */
  const knows = async (all: Awaited<ReturnType<typeof shares>>, signal?: Cancellable) => {
    for (const kind of ['calendar', 'addressbook'] as const) {
      if (hasAnyRight(core.template(kind, all, ctx), ACCOUNT_OPENS)) return true
      for (const c of await inner.collections(kind, signal))
        if (hasAnyRight(await rightsOf(c, signal), ACCOUNT_OPENS)) return true
    }
    return false
  }

  /** Readable collections among `ids`, by id. */
  const readable = async (ids: readonly CollectionId[], signal?: Cancellable) => {
    const out = new Set<CollectionId>()
    for (const id of new Set(ids)) {
      const c = await inner.collection(id, signal).catch(() => null)
      if (c && (await rightsOf(c, signal)).includes('r')) out.add(id)
    }
    return out
  }

  const view: GroupwareView = {
    account: ctx.account,
    actor: ctx.actor,
    owner: ctx.owner,
    isOwner,
    async collections(kind, signal) {
      const own = await mine(signal)
      const out: VisibleCollection[] = []
      for (const c of await inner.collections(kind, signal)) {
        const rights = await rightsOf(c, signal)
        if (rights.includes('l') || (c.role === 'inbox' && rights.includes('r')))
          out.push(await visible(c, rights, own, signal))
      }
      return out
    },
    async collection(id, signal) {
      const c = await inner.collection(id, signal)
      const rights = await rightsOf(c, signal)
      // `1` alone: the delegate answers invitations in it, so it may address it; nothing is listed or read
      if (!hasAnyRight(rights, REACHES)) throw refuse.hidden(`collection ${id}`)
      return visible(c, rights, await mine(signal), signal)
    },
    async collectionByName(kind, name, signal) {
      const c = await inner.collectionByName(kind, name, signal)
      if (!c || !hasAnyRight(await rightsOf(c, signal), REACHES)) return null
      return view.collection(c.id, signal)
    },
    async createCollection(spec, origin, signal) {
      const all = await shares(signal)
      if (!core.template(spec.kind, all, ctx).includes('k'))
        throw (await knows(all, signal))
          ? refuse.denied(`creating a ${spec.kind} needs k`)
          : refuse.hidden('the account')
      const created = await inner.createCollection(spec, origin, signal)
      let acl: AclEntry[] = []
      for (const s of all) {
        const rights = onCollection(normalizeRights(spec.kind, s.rights[spec.kind] ?? ''))
        if (!rights) continue
        await core.writeEntry(ctx, target(created, acl), s.grantee, rights, false, signal)
        acl = [...acl, { identifier: s.grantee, rights }]
      }
      // a creator holding only the template's `k` gets the collection back, though it may not see it again
      return visible(created, await rightsOf(created, signal), await mine(signal), signal)
    },
    async updateCollection(id, patch, origin, signal) {
      if (isOwner) return inner.updateCollection(id, patch, origin, signal)
      const own: Record<string, unknown> = {}
      const rest: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(patch)) (PER_USER.has(k) ? own : rest)[k] = v
      const { collection } = await need(id, Object.keys(rest).length ? 'x' : 'l', signal)
      if (Object.keys(rest).length) await inner.updateCollection(id, rest as CollectionPatch, origin, signal)
      if (own.deadProperties) {
        const dead: Record<string, string> = { ...(await mine(signal)).get(id)?.deadProperties }
        for (const [k, v] of Object.entries(own.deadProperties as CollectionPatch['deadProperties'] & object))
          if (v === null) delete dead[k]
          else dead[k] = v
        checkDeadProperties(dead)
        own.deadProperties = dead
      }
      if (Object.keys(own).length) {
        await publish(await sd.setPerUserCollection(principal, id, own as PerUserCollection, signal), collection.kind)
        if ('isSubscribed' in own) await core.hooks.recount(principal, ctx.account, signal)
      }
      return view.collection(id, signal)
    },
    async deleteCollection(id, origin, signal) {
      const { collection } = await need(id, 'x', signal)
      const token = await inner.deleteCollection(id, origin, signal)
      await core.forgetObject(ctx.account, collection.kind, id, signal)
      return token
    },
    async put(collection, name, bytes, parsed, opts, signal) {
      if (!isOwner) {
        const c = await inner.collection(collection, signal)
        const rights = await rightsOf(c, signal)
        // `1` alone lets a delegate answer invitations without seeing the calendar otherwise
        if (!hasAnyRight(rights, REACHES)) throw refuse.hidden(`collection ${collection}`)
        const [existing] = await first(inner.get(collection, [name], { parsed: true }, signal))
        const emails = ctx.self.emails
        const was = existing?.parsed as ParsedObject
        const allowed = existing
          ? rights.includes('w') ||
            (rights.includes('2') && organizes(was, emails) && organizes(parsed, emails)) ||
            (rights.includes('1') && onlyReplies(was, parsed, [...ctx.owner.emails, ...emails]))
          : rights.includes('i')
        if (!allowed) throw refuse.denied(`${existing ? 'changing' : 'adding'} ${name} is not allowed`)
      }
      return inner.put(collection, name, bytes, parsed, opts, signal)
    },
    async *get(collection, names, fields, signal) {
      await need(collection, 'r', signal)
      yield* inner.get(collection, names, fields, signal)
    },
    async getById(ids, fields, signal) {
      const found = await inner.getById(ids, fields, signal)
      if (isOwner) return found
      const ok = await readable(
        found.map((o) => o.collection),
        signal,
      )
      return found.filter((o) => ok.has(o.collection))
    },
    async delete(collection, name, precondition, origin, signal) {
      await need(collection, 'te', signal)
      return inner.delete(collection, name, precondition, origin, signal)
    },
    async move(from, name, to, toName, opts, signal) {
      await need(from, 'te', signal)
      const { rights } = await need(to, 'i', signal)
      // replacing an object needs `w`, as in `put`; without it the store refuses an existing target in the same commit
      return inner.move(from, name, to, toName, { ...opts, overwrite: opts.overwrite && rights.includes('w') }, signal)
    },
    async *query(q, fields, signal) {
      if (isOwner) {
        yield* inner.query(q, fields, signal)
        return
      }
      const scope =
        q.collections ?? (await inner.collections(q.kind, signal)).filter((c) => c.role !== 'inbox').map((c) => c.id)
      const ok = [...(await readable(scope, signal))]
      if (ok.length) yield* inner.query({ ...q, collections: ok }, fields, signal)
    },
    async changesSince(scope, since, limit, signal) {
      if ('collection' in scope) await need(scope.collection, 'r', signal)
      const r = await inner.changesSince(scope, since, limit, signal)
      if (isOwner || r.status === 'expired' || 'collection' in scope) return r
      const known = new Set<CollectionId>()
      for (const c of await inner.collections(scope.kind, signal))
        if (hasAnyRight(await rightsOf(c, signal), KNOWN_RIGHTS)) known.add(c.id)
      const ok = await readable([...new Set(r.objects.map((o) => o.collection))], signal)
      return {
        ...r,
        objects: r.objects.filter((o) => ok.has(o.collection)),
        // a collection the actor no longer knows reads as removed
        collections: r.collections.map((c) => (known.has(c.id) || c.removed ? c : { ...c, removed: true })),
      }
    },
    token: (signal) => inner.token(signal),
    watch: (listener, signal) => inner.watch(listener, signal),
    async accountRights(kind, signal) {
      return core.template(kind, await shares(signal), ctx)
    },
    async getAcl(collection, signal) {
      const { collection: c } = await need(collection, 'a', signal)
      return (await sd.collectionAcl(collection, signal)).map((e) => ({
        identifier: e.identifier,
        rights: normalizeRights(c.kind, e.rights),
      }))
    },
    async setAcl(collection, entry, _origin, signal) {
      const { collection: c, rights } = await need(collection, 'a', signal)
      await core.grant(ctx, target(c, await sd.collectionAcl(collection, signal)), entry, rights, refuse, signal)
      return inner.token(signal)
    },
    async freeBusy(range, signal, maskUid) {
      const ids: CollectionId[] = []
      const zones = new Map<CollectionId, TimeZoneId | null>()
      for (const c of await inner.collections('calendar', signal))
        if (c.role !== 'inbox' && c.includeInAvailability !== 'none' && (await rightsOf(c, signal)).includes('0')) {
          ids.push(c.id)
          zones.set(c.id, c.timeZone)
        }
      if (!ids.length) return []
      const out: { start: number; end: number; freeBusy: FreeBusyType }[] = []
      const q = { kind: 'calendar', collections: ids, timeRange: range } as const
      for await (const page of inner.query(q, { parsed: true }, signal))
        for (const hit of page) {
          const parsed = hit.parsed
          if (parsed?.kind !== 'calendar' || parsed.index.uid === maskUid) continue
          // a range outside the object's index window is answered by expanding it (busyInstances)
          for (const i of busyOf(parsed, range, zones.get(hit.collection) ?? null))
            if (i.start < range.end && i.end > range.start)
              out.push({ start: i.start, end: i.end, freeBusy: i.freeBusy })
        }
      return out.sort((a, b) => a.start - b.start)
    },
    async perUser(ids, signal) {
      return isOwner ? new Map() : sd.perUserEvents(principal, ids, signal)
    },
    async setPerUser(id, data, _origin, signal) {
      if (isOwner) throw refuse.cannot("the owner's per-user data is the event itself")
      const [object] = await view.getById([id], {}, signal)
      if (!object) throw new GroupwareError('GW_NO_OBJECT', `object ${id} does not exist`)
      const { collection } = await need(object.collection, 's', signal)
      return publish(await sd.setPerUserEvent(principal, id, data, signal), collection.kind)
    },
    close: () => inner.close(),
  }
  return view
}

async function first<T>(pages: AsyncIterable<readonly T[]>): Promise<T[]> {
  for await (const page of pages) return [...page]
  return []
}
