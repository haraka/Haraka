import { randomUUID } from 'node:crypto'
import type { Collection, CollectionId, CollectionPatch } from 'haraka-suite/groupware'
import type { VisibleCollection } from 'haraka-suite/store'
import { type Args, isObject, optBool, optStr, str } from '../args.ts'
import { setDefault } from '../contacts.ts'
import type { MethodContext, MethodSpec } from '../dispatch.ts'
import { invalidProperties, SetError } from '../errors.ts'
import {
  type AccountResolver,
  applyPatch,
  changesArgs,
  checkState,
  getArgs,
  patchedProperties,
  pick,
  SetResult,
  setArgs,
} from '../standard.ts'
import { CALENDARS } from './events.ts'
import { type Groupware, gwChanges, gwState, gwTry, visibleCollections } from './gw.ts'
import { isZone } from './time.ts'
import {
  isView,
  myRightsOf,
  normalisedShareWith,
  patchedShareWith,
  rightsOn,
  shareWithChanges,
  shareWithOf,
  writeCollectionShares,
} from '../share.ts'

export const CALENDAR_PROPERTIES = [
  'id',
  'name',
  'description',
  'color',
  'sortOrder',
  'isSubscribed',
  'isVisible',
  'isDefault',
  'includeInAvailability',
  'defaultAlertsWithTime',
  'defaultAlertsWithoutTime',
  'timeZone',
  'shareWith',
  'myRights',
]

/** draft-35 §4: `myRights` from the RFC 4314 letters; `shareWith` for holders of `a` only. */
export function calendarOf(c: Collection): Record<string, unknown> {
  return {
    id: c.id,
    name: c.displayName,
    description: c.description,
    color: c.color,
    sortOrder: c.sortOrder,
    isSubscribed: c.isSubscribed,
    isVisible: c.isVisible,
    isDefault: c.role === 'default',
    includeInAvailability: c.includeInAvailability,
    defaultAlertsWithTime: c.defaultAlertsWithTime,
    defaultAlertsWithoutTime: c.defaultAlertsWithoutTime,
    timeZone: c.timeZone,
    shareWith: shareWithOf('calendar', 'acl' in c ? (c as VisibleCollection).acl : null),
    myRights: myRightsOf('calendar', rightsOn(c)),
  }
}

/** CSS Color Module 3: a colour name or `#rgb`/`#rrggbb` (draft-35 §4 `color`). */
const COLOR = /^(#[0-9a-f]{3}|#[0-9a-f]{6}|[a-z]+)$/i
const AVAILABILITY = ['all', 'attending', 'none']
const SERVER_SET = ['id', 'isDefault', 'myRights']

/** Default alerts: a map of Alerts, never with an AbsoluteTrigger (draft-35 §4). */
const isDefaultAlerts = (v: unknown) =>
  v === null ||
  (isObject(v) &&
    Object.values(v).every((a) => isObject(a) && isObject(a.trigger) && a.trigger['@type'] !== 'AbsoluteTrigger'))

/** The validated Calendar properties a client may set, as a store patch. */
function calendarPatch(o: Readonly<Record<string, unknown>>): CollectionPatch & { displayName: string } {
  const bad: string[] = []
  if (typeof o.name !== 'string' || !o.name || Buffer.byteLength(o.name) > 255) bad.push('name')
  if (o.description !== undefined && o.description !== null && typeof o.description !== 'string')
    bad.push('description')
  if (o.color !== undefined && o.color !== null && (typeof o.color !== 'string' || !COLOR.test(o.color)))
    bad.push('color')
  const sortOrder = o.sortOrder ?? 0
  if (!Number.isSafeInteger(sortOrder) || (sortOrder as number) < 0 || (sortOrder as number) >= 2 ** 31)
    bad.push('sortOrder')
  for (const b of ['isSubscribed', 'isVisible']) if (o[b] !== undefined && typeof o[b] !== 'boolean') bad.push(b)
  if (o.includeInAvailability !== undefined && !AVAILABILITY.includes(o.includeInAvailability as string))
    bad.push('includeInAvailability')
  for (const k of ['defaultAlertsWithTime', 'defaultAlertsWithoutTime'])
    if (o[k] !== undefined && !isDefaultAlerts(o[k])) bad.push(k)
  if (o.timeZone !== undefined && o.timeZone !== null && !isZone(o.timeZone)) bad.push('timeZone')
  for (const k of Object.keys(o)) if (!CALENDAR_PROPERTIES.includes(k)) bad.push(k)
  if (bad.length) throw invalidProperties(bad)
  return {
    displayName: o.name as string,
    description: (o.description as string | null | undefined) ?? null,
    color: (o.color as string | null | undefined) ?? null,
    sortOrder: sortOrder as number,
    isSubscribed: (o.isSubscribed as boolean | undefined) ?? true,
    isVisible: (o.isVisible as boolean | undefined) ?? true,
    includeInAvailability: (o.includeInAvailability as Collection['includeInAvailability'] | undefined) ?? 'all',
    defaultAlertsWithTime: (o.defaultAlertsWithTime as Collection['defaultAlertsWithTime'] | undefined) ?? null,
    defaultAlertsWithoutTime:
      (o.defaultAlertsWithoutTime as Collection['defaultAlertsWithoutTime'] | undefined) ?? null,
    timeZone: (o.timeZone as string | null | undefined) ?? null,
  }
}

export function calendarMethodsOf(resolve: AccountResolver, gw: Groupware): [string, MethodSpec][] {
  async function get(args: Args, ctx: MethodContext) {
    const { account, ids, properties } = await getArgs(args, ctx, resolve, {
      allowAll: true,
      properties: CALENDAR_PROPERTIES,
    })
    const store = await gw.store(account, ctx.signal)
    const state = gwState(await store.token(ctx.signal))
    const all = new Map((await visibleCollections(store, 'calendar', ctx.signal)).map((c) => [c.id as string, c]))
    const list: Record<string, unknown>[] = []
    const notFound: string[] = []
    for (const id of ids ?? all.keys()) {
      const c = all.get(id)
      if (c) list.push(pick(calendarOf(c), properties))
      else notFound.push(id)
    }
    return { accountId: account.id, state, list, notFound }
  }

  async function changes(args: Args, ctx: MethodContext) {
    const { account, maxChanges } = await changesArgs(args, ctx, resolve)
    const store = await gw.store(account, ctx.signal)
    const r = await gwChanges(store, 'calendar', 'collections', str(args, 'sinceState'), maxChanges, ctx.signal)
    return { accountId: account.id, ...r }
  }

  async function set(args: Args, ctx: MethodContext) {
    const { account, ifInState, create, update, destroy } = await setArgs(args, ctx, resolve)
    const store = await gw.store(account, ctx.signal)
    const oldState = gwState(await store.token(ctx.signal))
    checkState(ifInState, oldState)
    const origin = gw.origin(ctx)
    const result = new SetResult()
    const removeEvents = optBool(args, 'onDestroyRemoveEvents', false)
    const calendars = new Map((await visibleCollections(store, 'calendar', ctx.signal)).map((c) => [c.id as string, c]))
    for (const [cid, obj] of Object.entries(create))
      await result.each('create', cid, ctx, async () => {
        for (const p of SERVER_SET) if (p in obj) throw invalidProperties([p], 'server-set')
        const { shareWith, ...props } = obj
        const shares =
          shareWith === undefined || shareWith === null
            ? []
            : shareWithChanges('calendar', {}, shareWith, account.owner.principalId)
        const { displayName, timeZone, description, color, sortOrder, includeInAvailability, ...rest } =
          calendarPatch(props)
        const made = await gwTry(async () => {
          const c = await store.createCollection(
            {
              kind: 'calendar',
              name: randomUUID(),
              displayName,
              description,
              color,
              sortOrder,
              timeZone,
              includeInAvailability,
              components: ['VEVENT', 'VTODO'],
            },
            origin,
            ctx.signal,
          )
          await writeCollectionShares(store, c.id, shares, origin, ctx.signal)
          // a delegate holding only the template's `k` keeps no per-user state on what it created
          if (isView(store) && !store.isOwner && !rightsOn(c).includes('l')) return c
          const updated = await store.updateCollection(c.id, rest, origin, ctx.signal)
          return isView(store) ? store.collection(c.id, ctx.signal) : updated
        })
        calendars.set(made.id, made)
        ctx.createdIds.set(cid, made.id)
        const { name: _n, shareWith: given, ...serverSet } = calendarOf(made)
        const normalised = normalisedShareWith('calendar', shares, given as never)
        // RFC 8620 §5.3: shareWith comes back only when the client did not send it or the server changed it
        result.created[cid] = {
          ...serverSet,
          ...(shareWith === undefined ? { shareWith: given } : normalised ? { shareWith: normalised } : {}),
        }
      })
    for (const [rawId, patch] of Object.entries(update))
      await result.each('update', rawId, ctx, async () => {
        const id = ctx.resolveId(rawId)
        const current = calendars.get(id)
        if (!current) throw new SetError('notFound')
        const before = calendarOf(current)
        const rights = rightsOn(current)
        const sharing = Object.keys(patch).some((k) => k === 'shareWith' || k.startsWith('shareWith/'))
        if (sharing && !rights.includes('a')) throw new SetError('forbidden', 'changing shareWith needs mayShare')
        const currentShares = before.shareWith as ReturnType<typeof shareWithOf>
        const shares = sharing
          ? shareWithChanges(
              'calendar',
              currentShares ?? {},
              patchedShareWith(currentShares, patch),
              account.owner.principalId,
            )
          : []
        const ro = patchedProperties(patch).filter(
          (p) => SERVER_SET.includes(p) && JSON.stringify(applyPatch(before, patch)[p]) !== JSON.stringify(before[p]),
        )
        if (ro.length) throw invalidProperties(ro, 'server-set')
        const { id: _id, isDefault: _d, myRights: _r, shareWith: _s, ...rest } = applyPatch(before, patch)
        // only what changed: a sharee changes its own per-user values without `x` (DESIGN §4)
        const full = calendarPatch(rest)
        const changed = Object.fromEntries(
          Object.entries(full).filter(
            ([k, v]) => JSON.stringify(v) !== JSON.stringify(before[k === 'displayName' ? 'name' : k]),
          ),
        ) as CollectionPatch
        await gwTry(() => writeCollectionShares(store, id as CollectionId, shares, origin, ctx.signal))
        const updated = Object.keys(changed).length
          ? await gwTry(() => store.updateCollection(id as CollectionId, changed, origin, ctx.signal))
          : current
        const next = isView(store) ? await store.collection(id as CollectionId, ctx.signal) : updated
        calendars.set(id, next)
        if ('isSubscribed' in changed && !account.isOwn) account.access?.subscriptionsChanged()
        const normalised = normalisedShareWith('calendar', shares, calendarOf(next).shareWith as never)
        result.updated[rawId] = normalised ? { shareWith: normalised } : null
      })
    for (const rawId of destroy)
      await result.each('destroy', rawId, ctx, async () => {
        const id = ctx.resolveId(rawId)
        const current = calendars.get(id)
        if (!current) throw new SetError('notFound')
        if (current.role === 'default') throw new SetError('forbidden', 'the default calendar cannot be destroyed')
        if (!rightsOn(current).includes('x')) throw new SetError('forbidden', 'needs mayDelete')
        if (!removeEvents)
          for await (const page of store.get(current.id, null, {}, ctx.signal))
            if (page.length) throw new SetError('calendarHasEvent')
        await gwTry(() => store.deleteCollection(current.id, origin, ctx.signal))
        calendars.delete(id)
        result.destroyed.push(rawId)
      })
    await setDefault(store, calendars, result, optStr(args, 'onSuccessSetIsDefault'), ctx, origin)
    return result.toJSON(account.id, oldState, gwState(await store.token(ctx.signal)))
  }

  return [
    ['Calendar/get', { capability: CALENDARS, handler: get }],
    ['Calendar/changes', { capability: CALENDARS, handler: changes }],
    ['Calendar/set', { capability: CALENDARS, handler: set }],
  ]
}
