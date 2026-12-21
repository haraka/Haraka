import type { PrincipalId } from 'haraka/core'
import type { SharingPrincipal } from '#store'
import { type Args, isObject, optStrList, str } from './args.ts'
import type { Groupware } from './calendars/gw.ts'
import type { MethodContext, MethodSpec } from './dispatch.ts'
import { MethodError, SetError } from './errors.ts'
import { utcDate } from './mail/headers.ts'
import type { SharingContext } from './share.ts'
import {
  ANYONE_PRINCIPAL_ID,
  granteeOfJmapId,
  JMAP_SHARING_CAPABILITIES,
  jmapPrincipalId,
  type PrincipalObject,
  principalType,
} from './sharing.ts'
import { CALENDARS } from './calendars/events.ts'
import { getArgs, page, pick, SetResult, setArgs } from './standard.ts'

/** draft-ietf-jmap-calendars: Principal/getAvailability and its account capability `maxAvailabilityDuration`. */
export const AVAILABILITY_CAPABILITY = 'urn:ietf:params:jmap:principals:availability'
/** The longest availability window a request may ask for. */
export const MAX_AVAILABILITY_DAYS = 366

export const PRINCIPAL_PROPERTIES = [
  'id',
  'type',
  'name',
  'description',
  'email',
  'timeZone',
  'capabilities',
  'accounts',
]

/** The directory has no change log (LDAP has none): Principal/changes and /queryChanges always say so (RFC 8620 §5.2). */
const STATE = '0'

/** Kinds shown as Principals: people, groups, shared accounts (type `other`) and resources; never lists, domains, tenants. */
const SHOWN: readonly SharingPrincipal['kind'][] = ['individual', 'group', 'shared', 'resource']
/** The longest directory walk a query makes. */
const MAX_PRINCIPALS = 10_000
const SEARCH_PAGE = 500

const isTarget = (p: SharingPrincipal) => p.kind === 'individual' || p.kind === 'group'

/** RFC 9670 Principal/get, /changes, /query, /queryChanges, /set (forbidden), and Principal/getAvailability. */
export function principalMethods(shared: SharingContext, calendars: Groupware | null): [string, MethodSpec][] {
  /** A principal of the user's tenant, or null: another tenant's answers as a missing one (invariant 2). */
  async function find(ctx: MethodContext, id: string): Promise<SharingPrincipal | 'anyone' | null> {
    const grantee = granteeOfJmapId(id)
    if (grantee === 'anyone') return 'anyone'
    if (grantee === null) return null
    const p = await shared.principals.principal(grantee as PrincipalId, ctx.signal)
    const actor = await shared.actor(ctx)
    return p && !p.disabled && SHOWN.includes(p.kind) && p.tenant === actor.tenant ? p : null
  }

  async function all(ctx: MethodContext, text?: string): Promise<SharingPrincipal[]> {
    const actor = await shared.actor(ctx)
    const out: SharingPrincipal[] = []
    let after: string | undefined
    do {
      const r = await shared.principals.search(
        {
          tenant: actor.tenant,
          kinds: SHOWN,
          limit: SEARCH_PAGE,
          ...(text ? { text } : {}),
          ...(after ? { after } : {}),
        },
        ctx.signal,
      )
      out.push(...r.items.filter((p) => !p.disabled && SHOWN.includes(p.kind) && p.tenant === actor.tenant))
      after = r.next ?? undefined
    } while (after && out.length < MAX_PRINCIPALS)
    if (after) shared.principals.endSearch?.(after)
    return out
  }

  async function objectOf(ctx: MethodContext, p: SharingPrincipal | 'anyone'): Promise<PrincipalObject> {
    if (p === 'anyone')
      return {
        id: ANYONE_PRINCIPAL_ID,
        type: 'group',
        name: 'Everyone',
        description: null,
        email: null,
        timeZone: null,
        capabilities: { [JMAP_SHARING_CAPABILITIES.mailShare]: { mayShareWith: shared.shareWithAnyone } },
        accounts: null,
      }
    const accessible = (await shared.accessible(ctx)).filter((a) => a.owner.id === p.id)
    const email = p.emails[0] ?? null
    const address = email && `mailto:${email}`
    const calendarAccount = accessible.find((a) => a.kinds.includes('calendar'))?.account ?? null
    return {
      id: jmapPrincipalId(p.id),
      type: principalType(p.kind),
      name: p.displayName ?? p.name,
      description: null,
      email,
      timeZone: null,
      capabilities: {
        [JMAP_SHARING_CAPABILITIES.mailShare]: { mayShareWith: isTarget(p) },
        ...(calendars && p.account !== null
          ? {
              [CALENDARS]: {
                accountId: calendarAccount,
                mayGetAvailability: true,
                mayShareWith: isTarget(p),
                calendarAddress: address,
                sendTo: address && { imip: address },
              },
            }
          : {}),
      },
      accounts: accessible.length
        ? Object.fromEntries(accessible.map((a) => [a.account, shared.sessionAccount(a, ctx.principal, ctx.base)]))
        : null,
    }
  }

  async function get(args: Args, ctx: MethodContext) {
    const { account, ids, properties } = await getArgs(args, ctx, shared.own, {
      allowAll: true,
      properties: PRINCIPAL_PROPERTIES,
    })
    const list: Record<string, unknown>[] = []
    const notFound: string[] = []
    if (ids === null) {
      const everyone: (SharingPrincipal | 'anyone')[] = ['anyone', ...(await all(ctx))]
      if (everyone.length > ctx.limits.maxObjectsInGet) throw new MethodError('requestTooLarge', 'use Principal/query')
      for (const p of everyone) list.push(pick({ ...(await objectOf(ctx, p)) }, properties))
    } else
      for (const id of ids) {
        const p = await find(ctx, id)
        if (p) list.push(pick({ ...(await objectOf(ctx, p)) }, properties))
        else notFound.push(id)
      }
    return { accountId: account.id, state: STATE, list, notFound }
  }

  /** RFC 9670 §2.3 FilterCondition, and the RFC 8620 §5.5 operators. */
  function matches(o: PrincipalObject, f: Record<string, unknown>): boolean {
    if ('operator' in f) {
      const conds = (Array.isArray(f.conditions) ? f.conditions : []) as Record<string, unknown>[]
      if (f.operator === 'AND') return conds.every((c) => matches(o, c))
      if (f.operator === 'OR') return conds.some((c) => matches(o, c))
      if (f.operator === 'NOT') return !conds.some((c) => matches(o, c))
      throw new MethodError('unsupportedFilter', `operator ${String(f.operator)}`)
    }
    const has = (v: string | null, q: unknown) => v?.toLowerCase().includes(String(q).toLowerCase()) === true
    for (const [k, v] of Object.entries(f)) {
      if (k === 'accountIds') {
        if (!Array.isArray(v) || !Object.keys(o.accounts ?? {}).some((id) => v.includes(id))) return false
      } else if (k === 'email') {
        if (!has(o.email, v)) return false
      } else if (k === 'name') {
        if (!has(o.name, v)) return false
      } else if (k === 'text') {
        if (!has(o.name, v) && !has(o.email, v) && !has(o.description, v)) return false
      } else if (k === 'type') {
        if (o.type !== v) return false
      } else if (k === 'timeZone') {
        if (o.timeZone !== v) return false
      } else throw new MethodError('unsupportedFilter', `unknown condition ${k}`)
    }
    return true
  }

  async function query(args: Args, ctx: MethodContext) {
    const account = await shared.own(ctx, str(args, 'accountId'))
    const filter = args.filter === undefined || args.filter === null ? {} : args.filter
    if (!isObject(filter)) throw new MethodError('invalidArguments', 'filter must be an object')
    const sort = (Array.isArray(args.sort) ? args.sort : []) as { property?: unknown; isAscending?: unknown }[]
    for (const k of sort)
      if (!isObject(k)) throw new MethodError('invalidArguments', 'bad sort')
      else if (k.property !== 'name' && k.property !== 'email')
        throw new MethodError('unsupportedSort', `cannot sort by ${String(k.property)}`)
    const text = typeof filter.text === 'string' ? filter.text : undefined
    const objects: PrincipalObject[] = []
    for (const p of ['anyone' as const, ...(await all(ctx, text))]) {
      const o = await objectOf(ctx, p)
      if (matches(o, filter)) objects.push(o)
    }
    const keys = sort.length ? sort : [{ property: 'name', isAscending: true }]
    const ids = objects
      .toSorted((a, b) => {
        for (const k of keys) {
          const p = k.property as 'name' | 'email'
          const c = (a[p] ?? '').localeCompare(b[p] ?? '')
          if (c) return k.isAscending === false ? -c : c
        }
        return a.id < b.id ? -1 : 1
      })
      .map((o) => o.id)
    const { position, items } = page(ids, args)
    return {
      accountId: account.id,
      queryState: STATE,
      canCalculateChanges: false,
      position,
      ids: items,
      ...(args.calculateTotal === true ? { total: ids.length } : {}),
    }
  }

  const noChanges = async (args: Args, ctx: MethodContext): Promise<Record<string, unknown>> => {
    await shared.own(ctx, str(args, 'accountId'))
    throw new MethodError('cannotCalculateChanges', 'the directory keeps no change log; get or query again')
  }

  async function set(args: Args, ctx: MethodContext) {
    const { account, create, update, destroy } = await setArgs(args, ctx, shared.own)
    const result = new SetResult()
    // RFC 9670 §6.1: names and addresses come from the directory, never from a client
    const refuse = async () => {
      throw new SetError('forbidden', 'principals are managed in the directory')
    }
    for (const id of Object.keys(create)) await result.each('create', id, ctx, refuse)
    for (const id of Object.keys(update)) await result.each('update', id, ctx, refuse)
    for (const id of destroy) await result.each('destroy', id, ctx, refuse)
    return result.toJSON(account.id, STATE, STATE)
  }

  /**
   * Busy time of the principal's calendars whose free/busy the user may read (`0`, by default everyone in the tenant)
   * and that count for availability. Event details are not shown (`event` is null).
   */
  async function getAvailability(args: Args, ctx: MethodContext) {
    const account = await shared.own(ctx, str(args, 'accountId'))
    const start = Date.parse(str(args, 'utcStart'))
    const end = Date.parse(str(args, 'utcEnd'))
    if (Number.isNaN(start) || Number.isNaN(end) || end <= start)
      throw new MethodError('invalidArguments', 'utcStart and utcEnd must be UTCDates, start before end')
    if (end - start > MAX_AVAILABILITY_DAYS * 86_400_000)
      throw new MethodError('invalidArguments', `at most ${MAX_AVAILABILITY_DAYS} days`)
    optStrList(args, 'eventProperties')
    // an unknown principal, another tenant's, or one without calendars is busy never (no existence leak)
    const p = await find(ctx, str(args, 'id'))
    const actor = await shared.actor(ctx)
    const view =
      p === null || p === 'anyone' || p.account === null
        ? null
        : await shared.sharing.openGroupware(actor, p.account, ctx.signal).catch(() => null)
    let busy: Awaited<ReturnType<NonNullable<typeof view>['freeBusy']>> = []
    if (view)
      try {
        busy = await view.freeBusy({ start, end }, ctx.signal)
      } finally {
        await view.close()
      }
    const status = (f: string) =>
      f === 'BUSY-TENTATIVE' ? 'tentative' : f === 'BUSY-UNAVAILABLE' ? 'unavailable' : 'confirmed'
    return {
      accountId: account.id,
      list: busy.map((b) => ({
        utcStart: utcDate(Math.max(b.start, start)),
        utcEnd: utcDate(Math.min(b.end, end)),
        busyStatus: status(b.freeBusy),
        event: null,
      })),
    }
  }

  const capability = JMAP_SHARING_CAPABILITIES.principals
  return [
    ['Principal/get', { capability, handler: get }],
    ['Principal/changes', { capability, handler: noChanges }],
    ['Principal/query', { capability, handler: query }],
    ['Principal/queryChanges', { capability, handler: noChanges }],
    ['Principal/set', { capability, handler: set }],
    ...(calendars
      ? ([['Principal/getAvailability', { capability: AVAILABILITY_CAPABILITY, handler: getAvailability }]] as [
          string,
          MethodSpec,
        ][])
      : []),
  ]
}
