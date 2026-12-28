import { BOOKING_CAPABILITY, BOOKING_PAGE_PROPERTIES } from '#jmap/booking'
import { LIMITS, WEEKDAYS } from '../../booking/model.ts'
import type { JsonSchema } from '../schema.ts'
import { complete, type Tool, type ToolContext, ToolError } from '../tools.ts'
import { get, type Jmap, type JmapBackend, jmapFor, setErrors } from './backend.ts'

const USING = ['urn:ietf:params:jmap:core', BOOKING_CAPABILITY]

const minutes = ([minimum, maximum]: readonly [number, number], description: string): JsonSchema => ({
  type: 'integer',
  description,
  minimum,
  maximum,
})

const HOURS_RANGE = {
  type: 'string',
  description: 'HH:MM in timeZone; end may be 24:00',
  minLength: 5,
  maxLength: 5,
} as const

/** The writable page properties; `maxPerDay` and `calendarId` are untyped so they also take null. */
const PAGE_INPUT: Readonly<Record<string, JsonSchema>> = {
  slug: {
    type: 'string',
    description: 'The page address, /book/<slug>: a-z, 0-9 and inner hyphens, unique in your mail domain',
    minLength: LIMITS.slugMin,
    maxLength: LIMITS.slugMax,
  },
  title: { type: 'string', minLength: 1, maxLength: LIMITS.title },
  shownAs: {
    type: 'string',
    description: 'The name visitors see; default your display name, never your address',
    maxLength: LIMITS.title,
  },
  description: { type: 'string', maxLength: LIMITS.description },
  location: { type: 'string', description: 'Text or a URL', maxLength: LIMITS.location },
  duration: minutes(LIMITS.duration, 'Minutes; default 30'),
  slotStep: minutes(LIMITS.slotStep, 'Minutes between slot starts; default 30'),
  hours: {
    type: 'object',
    description: 'Bookable hours by weekday; default mo-fr 09:00-17:00',
    properties: Object.fromEntries(
      WEEKDAYS.map((d) => [
        d,
        {
          type: 'array',
          maxItems: LIMITS.rangesPerDay,
          items: {
            type: 'object',
            properties: { start: HOURS_RANGE, end: HOURS_RANGE },
            required: ['start', 'end'],
            additionalProperties: false,
          },
        },
      ]),
    ),
    additionalProperties: false,
  },
  timeZone: { type: 'string', description: 'IANA zone; default Etc/UTC', maxLength: 64 },
  minNotice: minutes(LIMITS.minNotice, 'Minutes from now to the earliest slot; default 240'),
  maxDaysAhead: { type: 'integer', minimum: LIMITS.maxDaysAhead[0], maximum: LIMITS.maxDaysAhead[1] },
  bufferBefore: minutes(LIMITS.buffer, 'Free minutes needed before a booking'),
  bufferAfter: minutes(LIMITS.buffer, 'Free minutes kept after a booking'),
  maxPerDay: {
    description: 'Bookings a day at most (integer); null: no cap',
    minimum: LIMITS.maxPerDay[0],
    maximum: LIMITS.maxPerDay[1],
  },
  busyCalendarIds: {
    type: 'array',
    description: 'Calendars whose events make you busy; empty: every calendar',
    maxItems: LIMITS.calendars,
    items: { type: 'string', minLength: 1, maxLength: 255 },
  },
  calendarId: { description: 'The calendar bookings go to; null: the default', maxLength: 255 },
  notifyOwner: { type: 'boolean', description: 'Mail you a notice for each booking' },
  enabled: { type: 'boolean', description: 'false: the page takes no bookings' },
  video: {
    type: 'boolean',
    description: 'Bookings get a video call through the provider the server has loaded; default false',
  },
}

/** `busyCalendarIds` as a list for the tools; JMAP keeps it as a set of ids. */
function toJmap(args: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { busyCalendarIds: busy, ...rest } = args
  if (!Array.isArray(busy)) return rest
  return { ...rest, busyCalendarIds: busy.length ? Object.fromEntries(busy.map((id) => [id, true])) : null }
}

/** The page's link: its own mail domain on the scheme, port and path of the session's pages `url`. */
function linkOf(base: string, page: Readonly<Record<string, unknown>>): string {
  const url = new URL(base)
  url.hostname = String(page.domain)
  return `${url.origin}${url.pathname}${page.slug}`
}

function fromJmap(page: Readonly<Record<string, unknown>>, base: string): Record<string, unknown> {
  const busy = page.busyCalendarIds as Record<string, true> | null
  return { ...page, busyCalendarIds: busy && Object.keys(busy), link: linkOf(base, page) }
}

/** Booking pages and their bookings through the in-process JMAP BookingPage and Booking methods. */
export function bookingTools(backend: JmapBackend): Tool[] {
  const open = (ctx: ToolContext) => jmapFor(backend, ctx)
  const pagesUrl = async (jmap: Jmap, ctx: ToolContext) => {
    const cap = (await backend.session(jmap.principal, ctx.signal)).capabilities[BOOKING_CAPABILITY] as
      | { url: string }
      | undefined
    if (!cap) throw new ToolError('booking pages are not allowed for this account')
    return cap.url
  }
  const pages = async (jmap: Jmap, ctx: ToolContext, ids: readonly string[] | null) => {
    const r = get(await jmap.run(USING, [['BookingPage/get', { ids, properties: BOOKING_PAGE_PROPERTIES }, 'g']]), 'g')
    const base = await pagesUrl(jmap, ctx)
    return (r.list as Record<string, unknown>[]).map((p) => fromJmap(p, base))
  }
  const set = async (jmap: Jmap, args: Record<string, unknown>) => {
    const r = get(await jmap.run(USING, [['BookingPage/set', args, 's']]), 's')
    const problem = setErrors(r)
    if (problem) throw new ToolError(problem)
    return r
  }
  // only after a successful set: the page is there
  const one = async (jmap: Jmap, ctx: ToolContext, id: string) =>
    complete((await pages(jmap, ctx, [id]))[0] as Record<string, unknown>)
  return [
    {
      name: 'booking_page_list',
      title: 'List booking pages',
      description: 'Your public booking pages, with their settings and links.',
      scope: 'calendar:read',
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async run(_args, ctx) {
        const list = await pages(open(ctx), ctx, null)
        return complete({ pages: list.slice(0, ctx.limits.maxResults), total: list.length })
      },
    },
    {
      name: 'booking_page_create',
      title: 'Create a booking page',
      description: 'A public page where others book a time in your free hours; each booking becomes an event.',
      scope: 'calendar:write',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: { type: 'object', properties: PAGE_INPUT, required: ['slug', 'title'], additionalProperties: false },
      async run(args, ctx) {
        const jmap = open(ctx)
        const r = await set(jmap, { create: { p: toJmap(args) } })
        return one(jmap, ctx, (r.created as Record<string, { id: string }>).p?.id as string)
      },
    },
    {
      name: 'booking_page_update',
      title: 'Change a booking page',
      description: 'Change any setting of a booking page; enabled: false stops new bookings.',
      scope: 'calendar:write',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'The id from booking_page_list', maxLength: 255 },
          ...PAGE_INPUT,
        },
        required: ['id'],
        additionalProperties: false,
      },
      async run(args, ctx) {
        const { id, ...patch } = args as { id: string } & Record<string, unknown>
        if (!Object.keys(patch).length) throw new ToolError('give a property to change')
        const jmap = open(ctx)
        await set(jmap, { update: { [id]: toJmap(patch) } })
        return one(jmap, ctx, id)
      },
    },
    {
      name: 'booking_list',
      title: 'List bookings',
      description: 'Upcoming bookings made through your booking pages, soonest first. Each is a calendar event.',
      scope: 'calendar:read',
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: { pageId: { type: 'string', description: 'Only this page’s bookings', maxLength: 255 } },
        additionalProperties: false,
      },
      async run(args, ctx) {
        const r = get(await open(ctx).run(USING, [['Booking/get', { ...args, ids: null }, 'g']]), 'g')
        const list = r.list as Record<string, unknown>[]
        return complete({ bookings: list.slice(0, ctx.limits.maxResults), total: list.length })
      },
    },
  ]
}
