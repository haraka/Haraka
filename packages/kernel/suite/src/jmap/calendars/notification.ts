import { type Args, isObject, optBool, optInt, optObject, optUint, str } from '../args.ts'
import { JmapAccount, newObjectId, type StoredObject } from '../account.ts'
import type { MethodContext, MethodSpec } from '../dispatch.ts'
import { MethodError, SetError } from '../errors.ts'
import { objectChanges, objectGet } from '../objects.ts'
import { type AccountResolver, checkState, SetResult, setArgs, stateNumber } from '../standard.ts'
import { CALENDARS } from './events.ts'
import { toUtcDate, UTC_DATE_TIME } from './time.ts'

const TYPE = 'CalendarEventNotification'
const PROPERTIES = [
  'id',
  'created',
  'changedBy',
  'comment',
  'type',
  'calendarEventId',
  'isDraft',
  'event',
  'eventPatch',
]
const KINDS = ['created', 'updated', 'destroyed']
/** Notifications kept per account: anyone can send iTIP messages, so the oldest go past this many. */
export const MAX_NOTIFICATIONS = 500

export interface NotificationInput {
  readonly changedBy: {
    readonly name: string
    readonly email: string | null
    readonly principalId: string | null
    readonly calendarAddress: string | null
  }
  readonly comment: string | null
  readonly type: 'created' | 'updated' | 'destroyed'
  readonly calendarEventId: string
  readonly isDraft?: boolean
  readonly event: Record<string, unknown>
  readonly eventPatch?: Record<string, unknown>
}

/**
 * Records a draft-35 §7 notification: a change someone else made (an applied iTIP message). Kept in account
 * metadata like the other JMAP-only objects.
 */
export async function recordCalendarEventNotification(account: JmapAccount, n: NotificationInput): Promise<string> {
  const id = newObjectId('n')
  await account.updateObjects(TYPE, (live) => {
    const out = new Map<string, Record<string, unknown> | null>()
    const oldest = [...live.values()].toSorted((a, b) => String(a.created).localeCompare(String(b.created)))
    for (const o of oldest.slice(0, Math.max(live.size + 1 - MAX_NOTIFICATIONS, 0))) out.set(o.id, null)
    out.set(id, { ...n, created: toUtcDate(account.now()) })
    return out
  })
  return id
}

function validate(f: Readonly<Record<string, unknown>>): void {
  for (const [k, v] of Object.entries(f)) {
    if (k === 'after' || k === 'before') {
      if (v !== null && (typeof v !== 'string' || !UTC_DATE_TIME.test(v)))
        throw new MethodError('invalidArguments', `${k} must be a UTCDate`)
    } else if (k === 'type') {
      if (!KINDS.includes(v as string)) throw new MethodError('invalidArguments', 'unknown type')
    } else if (k === 'calendarEventIds') {
      if (v !== null && (!Array.isArray(v) || !v.every((x) => typeof x === 'string')))
        throw new MethodError('invalidArguments', 'calendarEventIds must be a list of ids')
    } else throw new MethodError('unsupportedFilter', `unknown condition ${k}`)
  }
}

const matches = (n: StoredObject, f: Readonly<Record<string, unknown>>) =>
  (typeof f.after !== 'string' || String(n.created) >= f.after) &&
  (typeof f.before !== 'string' || String(n.created) < f.before) &&
  (f.type === undefined || n.type === f.type) &&
  (!Array.isArray(f.calendarEventIds) || f.calendarEventIds.includes(n.calendarEventId))

export function notificationMethods(resolve: AccountResolver): [string, MethodSpec][] {
  async function results(args: Args, ctx: MethodContext) {
    const account = await resolve(ctx, str(args, 'accountId'))
    const filter = optObject(args, 'filter') ?? {}
    validate(filter)
    const sort = (args.sort ?? [{ property: 'created', isAscending: false }]) as unknown
    if (!Array.isArray(sort) || sort.length > 1) throw new MethodError('invalidArguments', 'sort by created only')
    const s = sort[0] as Record<string, unknown> | undefined
    if (s && (!isObject(s) || s.property !== 'created')) throw new MethodError('unsupportedSort')
    const all = await account.objects(TYPE, ctx.signal)
    const up = s?.isAscending !== false
    const list = [...all.values()]
      .filter((n) => !n.destroyed && matches(n, filter))
      .toSorted(
        (a, b) =>
          (String(a.created) === String(b.created)
            ? a.id < b.id
              ? -1
              : 1
            : String(a.created) < String(b.created)
              ? -1
              : 1) * (up ? 1 : -1),
      )
    return { account, list, state: JmapAccount.state(all) }
  }

  async function query(args: Args, ctx: MethodContext) {
    const { account, list, state } = await results(args, ctx)
    const asked = optInt(args, 'position') ?? 0
    const position = asked < 0 ? Math.max(0, list.length + asked) : asked
    const limit = optUint(args, 'limit') ?? list.length
    return {
      accountId: account.id,
      queryState: state,
      canCalculateChanges: true,
      position,
      ids: list.slice(position, position + limit).map((n) => n.id),
      ...(optBool(args, 'calculateTotal', false) ? { total: list.length } : {}),
    }
  }

  /** As Email/queryChanges: everything changed since the old state is removed, then added back where it now sits. */
  async function queryChanges(args: Args, ctx: MethodContext) {
    const since = stateNumber(str(args, 'sinceQueryState'))
    if (since === null) throw new MethodError('cannotCalculateChanges')
    const { account, list } = await results(args, ctx)
    const ch = await account.objectChanges(TYPE, since, null, ctx.signal)
    const changed = new Set([...ch.created, ...ch.updated, ...ch.destroyed])
    const added = list.flatMap((n, index) => (changed.has(n.id) ? [{ id: n.id, index }] : []))
    const removed = [...ch.updated, ...ch.destroyed]
    const max = optUint(args, 'maxChanges')
    if (max !== null && removed.length + added.length > max) throw new MethodError('tooManyChanges')
    return {
      accountId: account.id,
      oldQueryState: String(since),
      newQueryState: ch.newState,
      removed,
      added,
      ...(optBool(args, 'calculateTotal', false) ? { total: list.length } : {}),
    }
  }

  /** draft-35 §7.3: only destroy (dismiss). */
  async function set(args: Args, ctx: MethodContext) {
    const { account, ifInState, create, update, destroy } = await setArgs(args, ctx, resolve)
    const oldState = JmapAccount.state(await account.objects(TYPE, ctx.signal))
    checkState(ifInState, oldState)
    const result = new SetResult()
    const refuse = async () => {
      throw new SetError('forbidden', 'notifications are created by the server')
    }
    for (const cid of Object.keys(create)) await result.each('create', cid, ctx, refuse)
    for (const id of Object.keys(update)) await result.each('update', id, ctx, refuse)
    await account.updateObjects(
      TYPE,
      async (live) => {
        const out = new Map<string, null>()
        for (const raw of destroy)
          await result.each('destroy', raw, ctx, async () => {
            if (!live.has(raw)) throw new SetError('notFound')
            out.set(raw, null)
            result.destroyed.push(raw)
          })
        return out
      },
      ctx.signal,
    )
    return result.toJSON(account.id, oldState, JmapAccount.state(await account.objects(TYPE, ctx.signal)))
  }

  return [
    [`${TYPE}/get`, { capability: CALENDARS, handler: objectGet(TYPE, resolve, PROPERTIES) }],
    [`${TYPE}/changes`, { capability: CALENDARS, handler: objectChanges(TYPE, resolve) }],
    [`${TYPE}/set`, { capability: CALENDARS, handler: set }],
    [`${TYPE}/query`, { capability: CALENDARS, handler: query }],
    [`${TYPE}/queryChanges`, { capability: CALENDARS, handler: queryChanges }],
  ]
}
