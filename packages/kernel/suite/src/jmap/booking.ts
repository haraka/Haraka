import type { Cancellable } from 'haraka/core'
import type { RecurrenceExpander } from '#groupware'
import { BOOKING_PROPERTY, scanCalendars, visitorOf } from '../booking/calendar.ts'
import { invalidPageProperties, LIMITS, PAGE_DEFAULTS } from '../booking/model.ts'
import { PAGE_TYPE, toPage } from '../booking/pages.ts'
import { type PageAddress, ownerDomain, type SlugRegistry } from '../booking/registry.ts'
import { videoOf } from '../booking/video.ts'
import type { VideoPages } from '../booking/video-pages.ts'
import { type JmapAccount, JmapAccount as Account, newObjectId } from './account.ts'
import { type Args, optStr } from './args.ts'
import { groupwareOf, visibleCollections } from './calendars/gw.ts'
import type { MethodContext, MethodSpec } from './dispatch.ts'
import { invalidProperties, MethodError, SetError } from './errors.ts'
import { utcDate } from './mail/headers.ts'
import { objectChanges, objectGet, visible } from './objects.ts'
import type { JmapPrincipal } from './protocol.ts'
import {
  type AccountResolver,
  applyPatch,
  checkState,
  getArgs,
  patchedProperties,
  pick,
  SetResult,
  setArgs,
} from './standard.ts'

/** Vendor capability for public booking pages: `BookingPage/get|set|changes` and `Booking/get`. */
export const BOOKING_CAPABILITY = 'https://harakamail.com/jmap/booking'

/** `domain` is server-set: the mail domain the page lives in. */
export const BOOKING_PAGE_PROPERTIES = ['id', ...Object.keys(PAGE_DEFAULTS), 'domain']
export const BOOKING_PROPERTIES = [
  'id',
  'pageId',
  'calendarId',
  'title',
  'start',
  'end',
  'name',
  'email',
  'note',
  'hostUrl',
]

/** How far ahead `Booking/get` looks for upcoming bookings. */
const UPCOMING_DAYS = 400

export interface BookingMethodOptions {
  readonly registry: SlugRegistry
  /** Whether the user may publish booking pages: its domain's switch. */
  readonly allowed: (principal: JmapPrincipal, signal?: Cancellable) => Promise<boolean>
  /** The pages with video on, for the operator's to-do count; absent: none are counted. */
  readonly videoPages?: VideoPages
  readonly expander: RecurrenceExpander
  readonly now: () => number
}

/**
 * The mail domain a stored page lives in: fixed when it is made, so a later change of the owner's primary address moves
 * nothing. A page from before pages had domains takes the owner's primary address's.
 */
const domainOf = (stored: Readonly<Record<string, unknown>>, owner: JmapPrincipal) =>
  typeof stored.domain === 'string' ? stored.domain : ownerDomain(owner)

function checkedPage(o: Record<string, unknown>): Record<string, unknown> {
  const bad = invalidPageProperties(o)
  if (bad.length) throw invalidProperties(bad)
  const { id: _id, ...page } = o
  return page
}

/** `BookingPage/get|set|changes` and `Booking/get` in the user's own account. */
export function bookingMethods(resolve: AccountResolver, o: BookingMethodOptions): [string, MethodSpec][] {
  const ref = (account: JmapAccount, page: string) => ({ account: account.id, page })
  const taken = (domain: string) => `another booking page at ${domain} has this address`

  const store = async (account: JmapAccount, signal: Cancellable) => {
    const gw = groupwareOf(account)
    if (!gw) throw new MethodError('accountNotSupportedByMethod', 'this server keeps no calendars')
    return gw.store(account, signal)
  }

  /** A page may only name the account's own calendars. */
  async function checkCalendars(account: JmapAccount, page: Record<string, unknown>, signal: Cancellable) {
    const ids = new Set((await visibleCollections(await store(account, signal), 'calendar', signal)).map((c) => c.id))
    const bad: string[] = []
    if (page.calendarId !== null && !ids.has(page.calendarId as never)) bad.push('calendarId')
    const busy = page.busyCalendarIds as Record<string, true> | null
    if (busy && Object.keys(busy).some((id) => !ids.has(id as never))) bad.push('busyCalendarIds')
    if (bad.length) throw invalidProperties(bad, 'not a calendar of this account')
  }

  /**
   * Keeps the links of the bookings still to come on a page working under an address it gives up (renamed, deleted):
   * until the last of them ends nobody else can take it.
   */
  async function keepLinks(
    account: JmapAccount,
    id: string,
    at: PageAddress,
    page: Record<string, unknown>,
    ctx: MethodContext,
  ) {
    const now = o.now()
    const found = await scanCalendars(await store(account, ctx.signal), {
      range: { start: now, end: now + UPCOMING_DAYS * 86_400_000 },
      ownerEmails: account.owner.emails,
      expander: o.expander,
      signal: ctx.signal,
    })
    const last = found.reduce((latest, i) => (i.page === id ? Math.max(latest, i.end) : latest), 0)
    if (last > now)
      await o.registry.retire(at, ref(account, id), toPage({ ...page, id }), (last - now) / 1000, ctx.signal)
  }

  const available = () => {
    if (!o.registry.available) throw new MethodError('serverUnavailable', 'booking pages need the key-value service')
  }

  const get = objectGet(PAGE_TYPE, resolve, BOOKING_PAGE_PROPERTIES)

  async function getPages(args: Args, ctx: MethodContext) {
    available()
    const res = await get(args, ctx)
    const account = await resolve(ctx, String(args.accountId))
    const wantsDomain = !Array.isArray(args.properties) || args.properties.includes('domain')
    // the KV holds only the slug index: one lost (a Redis flush) is filled in again as its owner looks
    for (const [id, page] of await account.live(PAGE_TYPE, ctx.signal)) {
      const at = { domain: domainOf(page, ctx.principal), slug: String(page.slug) }
      if ((await o.registry.lookup(at, ctx.signal)) === null) await o.registry.claim(at, ref(account, id), ctx.signal)
    }
    // pages from before they had a domain read as the owner's primary address's, as everywhere else
    return wantsDomain ? { ...res, list: res.list.map((p) => ({ domain: ownerDomain(ctx.principal), ...p })) } : res
  }

  async function set(args: Args, ctx: MethodContext) {
    available()
    const { account, ifInState, create, update, destroy } = await setArgs(args, ctx, resolve)
    const oldState = Account.state(await account.objects(PAGE_TYPE, ctx.signal))
    checkState(ifInState, oldState)
    const result = new SetResult()
    const write = (id: string, page: Record<string, unknown> | null) =>
      account.updateObjects(PAGE_TYPE, () => new Map([[id, page]]), ctx.signal)

    for (const [cid, obj] of Object.entries(create))
      await result.each('create', cid, ctx, async () => {
        if ('id' in obj) throw invalidProperties(['id'], 'server-set')
        if ('domain' in obj) throw invalidProperties(['domain'], 'server-set')
        if (!(await o.allowed(ctx.principal, ctx.signal)))
          throw new SetError('forbidden', 'booking pages are not allowed for this account')
        if ((await account.live(PAGE_TYPE, ctx.signal)).size >= LIMITS.pagesPerAccount)
          throw new SetError('overQuota', `at most ${LIMITS.pagesPerAccount} booking pages`)
        const page = checkedPage({ ...PAGE_DEFAULTS, ...obj })
        await checkCalendars(account, page, ctx.signal)
        const id = newObjectId('b')
        const at = { domain: ownerDomain(ctx.principal), slug: String(page.slug) }
        if (!(await o.registry.claim(at, ref(account, id), ctx.signal)))
          throw invalidProperties(['slug'], taken(at.domain))
        try {
          await write(id, { ...page, domain: at.domain })
        } catch (err) {
          await o.registry.release(at, ref(account, id), ctx.signal)
          throw err
        }
        if (page.video === true)
          await o.videoPages?.set({ account: account.id, page: id, slug: String(page.slug), video: true }, ctx.signal)
        ctx.createdIds.set(cid, id)
        result.created[cid] = { id }
      })

    for (const [rawId, patch] of Object.entries(update))
      await result.each('update', rawId, ctx, async () => {
        const id = ctx.resolveId(rawId)
        const before = (await account.live(PAGE_TYPE, ctx.signal)).get(id)
        if (!before) throw new SetError('notFound')
        if (patchedProperties(patch).includes('id')) throw invalidProperties(['id'], 'server-set')
        if (patchedProperties(patch).includes('domain')) throw invalidProperties(['domain'], 'server-set')
        const { domain: _domain, ...was } = visible(before)
        const domain = domainOf(before, ctx.principal)
        // RFC 8620 §5.3: a null patch value sets the property's default
        const page = checkedPage({ ...PAGE_DEFAULTS, ...applyPatch(was, patch) })
        await checkCalendars(account, page, ctx.signal)
        const moved = page.slug !== was.slug
        const to = { domain, slug: String(page.slug) }
        if (moved && !(await o.registry.claim(to, ref(account, id), ctx.signal)))
          throw invalidProperties(['slug'], taken(domain))
        try {
          await write(id, { ...page, domain })
        } catch (err) {
          if (moved) await o.registry.release(to, ref(account, id), ctx.signal)
          throw err
        }
        if (moved) {
          const from = { domain, slug: String(was.slug) }
          await keepLinks(account, id, from, was, ctx)
          await o.registry.release(from, ref(account, id), ctx.signal)
        }
        if (page.video === true || was.video === true)
          await o.videoPages?.set(
            { account: account.id, page: id, slug: String(page.slug), video: page.video === true },
            ctx.signal,
          )
        result.updated[rawId] = null
      })

    for (const rawId of destroy)
      await result.each('destroy', rawId, ctx, async () => {
        const id = ctx.resolveId(rawId)
        const before = (await account.live(PAGE_TYPE, ctx.signal)).get(id)
        if (!before) throw new SetError('notFound')
        const from = { domain: domainOf(before, ctx.principal), slug: String(before.slug) }
        await write(id, null)
        await keepLinks(account, id, from, before, ctx)
        await o.registry.release(from, ref(account, id), ctx.signal)
        if (before.video === true)
          await o.videoPages?.set({ account: account.id, page: id, slug: '', video: false }, ctx.signal)
        result.destroyed.push(rawId)
      })
    return result.toJSON(account.id, oldState, Account.state(await account.objects(PAGE_TYPE, ctx.signal)))
  }

  /**
   * The bookings (events a page made) that have not ended, soonest first; `ids` picks some by event id, `pageId` one
   * page's. Read-only: a booking is changed or cancelled as the event it is. `hostUrl` is where the owner joins the
   * video call; null for a booking without one.
   */
  async function bookings(args: Args, ctx: MethodContext) {
    const { account, ids, properties } = await getArgs(args, ctx, resolve, {
      allowAll: true,
      properties: BOOKING_PROPERTIES,
    })
    const pageId = optStr(args, 'pageId')
    const gw = await store(account, ctx.signal)
    const now = o.now()
    const found = await scanCalendars(gw, {
      range: { start: now, end: now + UPCOMING_DAYS * 86_400_000 },
      ownerEmails: account.owner.emails,
      expander: o.expander,
      signal: ctx.signal,
    })
    const all = new Map<string, Record<string, unknown>>()
    for (const i of found) {
      if (i.page === null || (pageId !== null && i.page !== pageId) || all.has(i.object)) continue
      const visitor = visitorOf(i.event, account.owner.emails)
      const mark = (i.event as unknown as Record<string, Record<string, unknown>>)[BOOKING_PROPERTY]
      all.set(i.object, {
        id: i.object,
        pageId: i.page,
        calendarId: i.collection,
        title: i.event.title ?? '',
        start: utcDate(i.start),
        end: utcDate(i.end),
        name: visitor?.name ?? '',
        email: visitor?.email ?? '',
        note: typeof mark?.note === 'string' ? mark.note : '',
        hostUrl: videoOf(i.event),
      })
    }
    const wanted = ids ?? [...all.keys()]
    return {
      accountId: account.id,
      state: String(await gw.token(ctx.signal)),
      list: wanted.flatMap((id) => {
        const b = all.get(id)
        return b ? [pick(b, properties)] : []
      }),
      notFound: wanted.filter((id) => !all.has(id)),
    }
  }

  return [
    ['BookingPage/get', { capability: BOOKING_CAPABILITY, handler: getPages }],
    ['BookingPage/set', { capability: BOOKING_CAPABILITY, handler: set }],
    ['BookingPage/changes', { capability: BOOKING_CAPABILITY, handler: objectChanges(PAGE_TYPE, resolve) }],
    ['Booking/get', { capability: BOOKING_CAPABILITY, handler: bookings }],
  ]
}
