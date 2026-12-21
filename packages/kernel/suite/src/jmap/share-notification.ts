import { type Cancellable, type ShareKind, toJmapRights } from 'haraka/core'
import type { ShareEvent, SharingService } from '#store'
import { type Args, optObject, str } from './args.ts'
import { JmapAccount, type StoredObject } from './account.ts'
import type { MethodContext, MethodSpec } from './dispatch.ts'
import { MethodError, SetError } from './errors.ts'
import { utcDate } from './mail/headers.ts'
import { objectChanges, objectGet } from './objects.ts'
import type { SharingContext } from './share.ts'
import { JMAP_SHARING_CAPABILITIES, jmapPrincipalId } from './sharing.ts'
import { type AccountResolver, checkState, page, SetResult, setArgs } from './standard.ts'

const TYPE = 'ShareNotification'

export const SHARE_NOTIFICATION_PROPERTIES = [
  'id',
  'created',
  'changedBy',
  'objectType',
  'objectAccountId',
  'objectId',
  'oldRights',
  'newRights',
  'name',
]

const OBJECT_TYPE: Readonly<Record<ShareKind, string>> = {
  mailbox: 'Mailbox',
  calendar: 'Calendar',
  addressbook: 'AddressBook',
  files: 'FileNode',
}

/** RFC 9670 §3: rights are the JMAP view of the letters when the event was written. */
function notificationOf(e: ShareEvent): Record<string, unknown> {
  return {
    created: utcDate(e.at),
    changedBy: {
      name: e.changedBy.name,
      email: e.changedBy.email,
      principalId: e.changedBy.principal === null ? null : jmapPrincipalId(e.changedBy.principal),
    },
    objectType: OBJECT_TYPE[e.kind],
    objectAccountId: e.account,
    objectId: e.object,
    oldRights: e.oldRights === null ? null : toJmapRights(e.kind, e.oldRights),
    newRights: e.newRights === null ? null : toJmapRights(e.kind, e.newRights),
    name: e.name,
  }
}

/**
 * The user's ShareEvents (kept by the sharing service in its own account) mirrored as metadata-backed objects
 *, so ShareNotification has states and /changes like Identity: new events are created, dismissed ones destroyed.
 */
export async function syncNotifications(account: JmapAccount, sharing: SharingService, signal?: Cancellable) {
  if (!account.access || !account.isOwn) return
  const events = await sharing.shareEvents(account.access.actor, signal)
  await account.updateObjects(
    TYPE,
    (live) => {
      const ids = new Set(events.map((e) => e.id))
      const out = new Map<string, Record<string, unknown> | null>()
      for (const e of events) if (!live.has(e.id)) out.set(e.id, notificationOf(e))
      for (const id of live.keys()) if (!ids.has(id)) out.set(id, null)
      return out
    },
    signal,
  )
}

/** The ShareNotification push state of the user's own account (none for other accounts). */
export async function shareNotificationStates(
  account: JmapAccount,
  sharing: SharingService,
): Promise<Record<string, string>> {
  if (!account.access || !account.isOwn) return {}
  await syncNotifications(account, sharing)
  return { [TYPE]: JmapAccount.state(await account.objects(TYPE)) }
}

/** RFC 9670 §3 ShareNotification/get, /changes, /set (destroy only), /query, /queryChanges, in the user's own account. */
export function shareNotificationMethods(shared: SharingContext): [string, MethodSpec][] {
  const synced: AccountResolver = async (ctx, id) => {
    const account = await shared.own(ctx, id)
    await syncNotifications(account, shared.sharing, ctx.signal)
    return account
  }

  async function set(args: Args, ctx: MethodContext) {
    const { account, ifInState, create, update, destroy } = await setArgs(args, ctx, synced)
    const oldState = JmapAccount.state(await account.objects(TYPE, ctx.signal))
    checkState(ifInState, oldState)
    const result = new SetResult()
    const forbidden = () => {
      throw new SetError('forbidden', 'share notifications can only be destroyed')
    }
    for (const cid of Object.keys(create)) await result.each('create', cid, ctx, async () => forbidden())
    for (const id of Object.keys(update)) await result.each('update', id, ctx, async () => forbidden())
    const live = await account.live(TYPE, ctx.signal)
    const gone: string[] = []
    for (const raw of destroy)
      await result.each('destroy', raw, ctx, async () => {
        const id = ctx.resolveId(raw)
        if (!live.has(id)) throw new SetError('notFound')
        gone.push(id)
        result.destroyed.push(raw)
      })
    if (gone.length) {
      await shared.sharing.dismissShareEvents(await shared.actor(ctx), gone, ctx.signal)
      await account.updateObjects(TYPE, () => new Map(gone.map((id) => [id, null])), ctx.signal)
    }
    return result.toJSON(account.id, oldState, JmapAccount.state(await account.objects(TYPE, ctx.signal)))
  }

  async function query(args: Args, ctx: MethodContext) {
    const account = await synced(ctx, str(args, 'accountId'))
    const filter = optObject(args, 'filter') ?? {}
    for (const k of Object.keys(filter))
      if (!['after', 'before', 'objectType', 'objectAccountId'].includes(k))
        throw new MethodError('unsupportedFilter', `unknown condition ${k}`)
    const sort = (Array.isArray(args.sort) ? args.sort : []) as { property?: unknown; isAscending?: unknown }[]
    for (const k of sort)
      if (k.property !== 'created') throw new MethodError('unsupportedSort', `cannot sort by ${String(k.property)}`)
    const ascending = sort[0]?.isAscending !== false
    const ok = (o: StoredObject) =>
      (filter.after === undefined || filter.after === null || (o.created as string) >= (filter.after as string)) &&
      (filter.before === undefined || filter.before === null || (o.created as string) < (filter.before as string)) &&
      (filter.objectType === undefined || o.objectType === filter.objectType) &&
      (filter.objectAccountId === undefined || o.objectAccountId === filter.objectAccountId)
    const all = await account.objects(TYPE, ctx.signal)
    const ids = [...all.values()]
      .filter((o) => !o.destroyed && ok(o))
      .toSorted((a, b) => {
        const c = (a.created as string).localeCompare(b.created as string) || (a.id < b.id ? -1 : 1)
        return ascending ? c : -c
      })
      .map((o) => o.id)
    const { position, items } = page(ids, args)
    return {
      accountId: account.id,
      queryState: JmapAccount.state(all),
      canCalculateChanges: false,
      position,
      ids: items,
      ...(args.calculateTotal === true ? { total: ids.length } : {}),
    }
  }

  async function queryChanges(args: Args, ctx: MethodContext): Promise<Record<string, unknown>> {
    await synced(ctx, str(args, 'accountId'))
    throw new MethodError('cannotCalculateChanges', 'ShareNotification/queryChanges is not supported; query again')
  }

  const capability = JMAP_SHARING_CAPABILITIES.principals
  return [
    [`${TYPE}/get`, { capability, handler: objectGet(TYPE, synced, SHARE_NOTIFICATION_PROPERTIES) }],
    [`${TYPE}/changes`, { capability, handler: objectChanges(TYPE, synced) }],
    [`${TYPE}/set`, { capability, handler: set }],
    [`${TYPE}/query`, { capability, handler: query }],
    [`${TYPE}/queryChanges`, { capability, handler: queryChanges }],
  ]
}
