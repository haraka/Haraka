import { type CompiledScript, compile, includedScripts, sendingCommands } from '@haraka/sieve'
import { calAddress } from '../../dav/scheduling/itip.ts'
import { utcToZoned } from '#jmap/calendars/time'
import type { JsonSchema } from '../schema.ts'
import { complete, HISTORY_NOTES, type Tool, type ToolContext, ToolError, untrusted } from '../tools.ts'
import { get, type Jmap, type JmapBackend, jmapFor, setErrors, USING, withAccount } from './backend.ts'

const str = (description: string, extra: Partial<JsonSchema> = {}): JsonSchema => ({
  type: 'string',
  description,
  ...extra,
})
const list = (description: string): JsonSchema => ({
  type: 'array',
  description,
  items: { type: 'string', maxLength: 500 },
  maxItems: 50,
})
const read = { readOnlyHint: true, openWorldHint: false } as const
const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const

const DATE = /^\d{4}-\d{2}-\d{2}$/
const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/

/** JSCalendar LocalDateTime (`YYYY-MM-DDTHH:MM:SS`) from a date, or a date-time without seconds. */
export function localDateTime(text: string): string {
  if (DATE.test(text)) return `${text}T00:00:00`
  if (LOCAL.test(text)) return text.length === 16 ? `${text}:00` : text
  throw new ToolError(`not a local date-time (YYYY-MM-DD or YYYY-MM-DDTHH:MM[:SS]): ${text}`)
}

const RANGE = {
  after: str('Start of the range: YYYY-MM-DD or YYYY-MM-DDTHH:MM, in timeZone'),
  before: str('End of the range (exclusive), same format'),
  timeZone: str('IANA time zone for the range and the times returned (default Etc/UTC)', { maxLength: 64 }),
} satisfies Record<string, JsonSchema>

const EVENT_FIELDS = {
  title: str('Title', { maxLength: 1000 }),
  start: str('Start: YYYY-MM-DDTHH:MM (local time in timeZone), or YYYY-MM-DD for an all-day event'),
  timeZone: str('IANA time zone of start (default Etc/UTC)', { maxLength: 64 }),
  duration: str('ISO 8601 duration, e.g. PT1H or P1D (default PT1H, or P1D for all-day)', { maxLength: 32 }),
  description: str('Notes', { maxLength: 100_000 }),
  location: str('Where', { maxLength: 1000 }),
  busy: { type: 'boolean', description: 'Shows as busy in free/busy (default true)' },
} satisfies Record<string, JsonSchema>

const EVENT_PROPERTIES = [
  'id',
  'baseEventId',
  'calendarIds',
  'title',
  'description',
  'start',
  'timeZone',
  'duration',
  'showWithoutTime',
  'locations',
  'freeBusyStatus',
  'utcStart',
  'utcEnd',
  'status',
]

const eventView = (e: Record<string, unknown>) => ({
  id: e.id,
  ...(e.baseEventId ? { seriesId: e.baseEventId } : {}),
  calendarIds: Object.keys(e.calendarIds as object),
  title: e.title ?? '',
  start: e.start,
  timeZone: e.timeZone ?? null,
  duration: e.duration ?? null,
  allDay: e.showWithoutTime === true,
  utcStart: e.utcStart,
  utcEnd: e.utcEnd,
  location:
    Object.values((e.locations as Record<string, { name?: string }> | undefined) ?? {})
      .map((l) => l.name)
      .filter(Boolean)
      .join('; ') || null,
  description: e.description ?? null,
  busy: e.freeBusyStatus !== 'free',
  status: e.status ?? null,
})

/** The patch or create object for the given event fields. */
function eventObject(args: Record<string, unknown>, creating: boolean): Record<string, unknown> {
  const o: Record<string, unknown> = {}
  if (typeof args.title === 'string') o.title = args.title
  if (typeof args.start === 'string') {
    const allDay = DATE.test(args.start)
    o.start = localDateTime(args.start)
    o.showWithoutTime = allDay
    if (creating || typeof args.timeZone === 'string') o.timeZone = allDay ? null : (args.timeZone ?? 'Etc/UTC')
    if (creating && typeof args.duration !== 'string') o.duration = allDay ? 'P1D' : 'PT1H'
  } else if (typeof args.timeZone === 'string') o.timeZone = args.timeZone
  if (typeof args.duration === 'string') {
    if (!/^P(?!$)(\d+W)?(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+S)?)?$/.test(args.duration))
      throw new ToolError(`not an ISO 8601 duration: ${args.duration}`)
    o.duration = args.duration
  }
  if (typeof args.description === 'string') o.description = args.description
  if (typeof args.location === 'string')
    o.locations = args.location ? { l1: { '@type': 'Location', name: args.location } } : null
  if (typeof args.busy === 'boolean') o.freeBusyStatus = args.busy ? 'busy' : 'free'
  return o
}

async function calendarIds(jmap: Jmap): Promise<{ id: string; name: string; isDefault?: boolean }[]> {
  const r = await jmap.run(USING.calendars, [['Calendar/get', { properties: ['id', 'name', 'isDefault'] }, 'c']])
  return get(r, 'c').list as { id: string; name: string; isDefault?: boolean }[]
}

async function eventsIn(jmap: Jmap, args: Record<string, unknown>, limit: number, properties = EVENT_PROPERTIES) {
  const timeZone = typeof args.timeZone === 'string' ? args.timeZone : 'Etc/UTC'
  const filter: Record<string, unknown> = {
    after: localDateTime(String(args.after)),
    before: localDateTime(String(args.before)),
  }
  if (typeof args.calendarId === 'string') filter.inCalendar = args.calendarId
  if (typeof args.text === 'string') filter.text = args.text
  const q = get(
    await jmap.run(USING.calendars, [
      ['CalendarEvent/query', { filter, expandRecurrences: true, timeZone, limit, calculateTotal: true }, 'q'],
    ]),
    'q',
  )
  const events = await jmap.get(USING.calendars, 'CalendarEvent/get', q.ids as string[], { properties })
  return { total: q.total as number, events }
}

/** `args` with `after` raised to the window start, in the range's time zone. */
function windowed(jmap: Jmap, args: Record<string, unknown>): Record<string, unknown> {
  if (jmap.since === null) return args
  const start = utcToZoned(Date.parse(jmap.since), typeof args.timeZone === 'string' ? args.timeZone : 'Etc/UTC')
  return localDateTime(String(args.after)) < start ? { ...args, after: start } : args
}

/** The limit's note on a result, for a limited caller. */
const calendarNote = (jmap: Jmap) =>
  jmap.historyDays === null ? {} : { historyLimit: HISTORY_NOTES.calendar(jmap.historyDays) }

/** What a set answers for an event that is not there: the same for an event the window hides. */
const hiddenEvent = (id: string) => `${id}: notFound`

/**
 * Whether the caller's history window shows the event (or occurrence) `id`: it ends inside the window, or it is a
 * series with an occurrence that does. A made-up id is not shown either.
 */
async function eventShown(jmap: Jmap, id: string): Promise<boolean> {
  const since = jmap.since
  if (since === null) return true
  const [event] = await jmap.get(USING.calendars, 'CalendarEvent/get', [id], {
    properties: ['uid', 'utcEnd', 'baseEventId'],
  })
  if (!event) return false
  if (String(event.utcEnd) >= since) return true
  if (event.baseEventId) return false
  const q = get(
    await jmap.run(USING.calendars, [
      ['CalendarEvent/query', { filter: { uid: event.uid, after: since.slice(0, -1) } }, 'q'],
    ]),
    'q',
  )
  return (q.ids as string[]).includes(id)
}

/**
 * Changing or deleting an event with other participants sends them iTIP mail as the user, so it needs `mail:send`
 * as `mail_send` does. Without it the change is made with `sendSchedulingMessages: false` and the result says so.
 */
async function setScheduled(
  jmap: Jmap,
  ctx: ToolContext,
  eventId: string,
  change: Record<string, unknown>,
): Promise<{ result: Record<string, unknown>; scheduling: Record<string, string> }> {
  const got = await jmap.run(USING.calendars, [
    ['CalendarEvent/get', { ids: [eventId], properties: ['participants'] }, 'g'],
  ])
  const participants = (
    get(got, 'g').list as { participants?: Record<string, { calendarAddress?: string }> | null }[]
  )[0]?.participants
  const mine = new Set((ctx.caller.principal?.emails ?? []).map((e) => calAddress(`mailto:${e}`)))
  const others = Object.values(participants ?? {}).some(
    (p) => typeof p.calendarAddress === 'string' && !mine.has(calAddress(p.calendarAddress)),
  )
  const run = async (send: boolean) =>
    get(await jmap.run(USING.calendars, [['CalendarEvent/set', { ...change, sendSchedulingMessages: send }, 's']]), 's')
  if (!others) return { result: await run(false), scheduling: {} }
  if (!ctx.caller.scopes.has('mail:send'))
    return {
      result: await run(false),
      scheduling: { schedulingMessages: 'not sent: telling the participants needs the mail:send scope' },
    }
  const sent = await run(true)
  const refused = Object.values({ ...(sent.notUpdated as object), ...(sent.notDestroyed as object) }).some(
    (e) => (e as { type?: string }).type === 'noSupportedScheduleMethods',
  )
  if (!refused) return { result: sent, scheduling: { schedulingMessages: 'sent' } }
  return {
    result: await run(false),
    scheduling: { schedulingMessages: 'not sent: this server has no scheduling service' },
  }
}

export function calendarTools(backend: JmapBackend): Tool[] {
  const open = (ctx: ToolContext, args: Record<string, unknown>) => jmapFor(backend, ctx, args.account)
  return withAccount([
    {
      name: 'calendar_list_calendars',
      title: 'List calendars',
      description: 'Every calendar with its id and name.',
      scope: 'calendar:read',
      annotations: read,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async run(args, ctx) {
        return complete({ calendars: await calendarIds(open(ctx, args)) })
      },
    },
    {
      name: 'calendar_list_events',
      title: 'List events',
      description:
        'Events in a time range, recurring events expanded into occurrences, earliest first. Occurrence ids are valid for update and delete of that occurrence.',
      scope: 'calendar:read',
      history: 'calendar',
      annotations: read,
      inputSchema: {
        type: 'object',
        properties: {
          ...RANGE,
          calendarId: str('Only this calendar', { maxLength: 255 }),
          text: str('Title, description or location contains', { maxLength: 500 }),
          limit: { type: 'integer', minimum: 1, maximum: 500 },
        },
        required: ['after', 'before'],
        additionalProperties: false,
      },
      async run(args, ctx) {
        const limit = Math.min(Number(args.limit ?? ctx.limits.maxResults), ctx.limits.maxResults)
        const jmap = open(ctx, args)
        const { total, events } = await eventsIn(jmap, windowed(jmap, args), limit)
        return untrusted({ total, events: events.map(eventView), ...calendarNote(jmap) })
      },
    },
    {
      name: 'calendar_free_busy',
      title: 'Free/busy',
      description: 'Busy periods (UTC) in a time range, overlapping events merged; no titles or details.',
      scope: 'calendar:read',
      annotations: read,
      inputSchema: { type: 'object', properties: RANGE, required: ['after', 'before'], additionalProperties: false },
      async run(args, ctx) {
        const { events } = await eventsIn(open(ctx, args), args, 10_000, [
          'utcStart',
          'utcEnd',
          'freeBusyStatus',
          'status',
        ])
        const spans = events
          .filter((e) => e.freeBusyStatus !== 'free' && e.status !== 'cancelled')
          .map((e) => ({ start: String(e.utcStart), end: String(e.utcEnd) }))
          .sort((a, b) => a.start.localeCompare(b.start))
        const busy: { start: string; end: string }[] = []
        for (const s of spans) {
          const last = busy.at(-1)
          if (!last || s.start > last.end) busy.push({ ...s })
          else if (s.end > last.end) last.end = s.end
        }
        return complete({ busy })
      },
    },
    {
      name: 'calendar_create_event',
      title: 'Create an event',
      description: 'Add an event to a calendar (default: the default calendar). No invitations are sent.',
      scope: 'calendar:write',
      annotations: write,
      inputSchema: {
        type: 'object',
        properties: {
          ...EVENT_FIELDS,
          calendarId: str('Calendar id (default: the default calendar)', { maxLength: 255 }),
          video: {
            type: 'boolean',
            description: 'Add a video call and put its link in the event (default false: the event has no invitees)',
          },
        },
        required: ['title', 'start'],
        additionalProperties: false,
      },
      async run(args, ctx) {
        const jmap = open(ctx, args)
        let calendarId = args.calendarId as string | undefined
        if (!calendarId) {
          const cals = await calendarIds(jmap)
          calendarId = (cals.find((c) => c.isDefault) ?? cals[0])?.id
          if (!calendarId) throw new ToolError('no calendar')
        }
        const r = await jmap.run(USING.calendars, [
          [
            'CalendarEvent/set',
            // no participants: nothing to send, and never by default (scheduling needs mail:send)
            {
              create: {
                e: {
                  calendarIds: { [calendarId]: true },
                  ...eventObject(args, true),
                  ...(typeof args.video === 'boolean' ? { 'harakamail.com:video': args.video } : {}),
                },
              },
              sendSchedulingMessages: false,
            },
            's',
          ],
        ])
        const created = (get(r, 's').created as Record<string, { id: string }> | undefined)?.e
        if (!created) throw new ToolError(`not created: ${setErrors(get(r, 's'))}`)
        return complete({ eventId: created.id })
      },
    },
    {
      name: 'calendar_update_event',
      title: 'Change an event',
      description:
        'Change fields of an event (or of one occurrence, by its occurrence id). Participants are told only with the mail:send scope.',
      scope: 'calendar:write',
      history: 'calendar',
      annotations: { ...write, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: { eventId: str('Event or occurrence id', { maxLength: 255 }), ...EVENT_FIELDS },
        required: ['eventId'],
        additionalProperties: false,
      },
      async run(args, ctx) {
        const patch = eventObject(args, false)
        if (!Object.keys(patch).length) throw new ToolError('nothing to change')
        const id = args.eventId as string
        const jmap = open(ctx, args)
        if (!(await eventShown(jmap, id))) throw new ToolError(`not updated: ${hiddenEvent(id)}`)
        const { result, scheduling } = await setScheduled(jmap, ctx, id, { update: { [id]: patch } })
        const failed = setErrors(result)
        if (failed) throw new ToolError(`not updated: ${failed}`)
        return complete({ eventId: id, updated: true, ...scheduling })
      },
    },
    {
      name: 'calendar_delete_event',
      title: 'Delete an event',
      description:
        'Delete an event, or one occurrence of a recurring event by its occurrence id. Participants are told only with the mail:send scope.',
      scope: 'calendar:write',
      history: 'calendar',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: { eventId: str('Event or occurrence id', { maxLength: 255 }) },
        required: ['eventId'],
        additionalProperties: false,
      },
      async run(args, ctx) {
        const id = args.eventId as string
        const jmap = open(ctx, args)
        if (!(await eventShown(jmap, id))) throw new ToolError(`not deleted: ${hiddenEvent(id)}`)
        const { result, scheduling } = await setScheduled(jmap, ctx, id, { destroy: [id] })
        const failed = setErrors(result)
        if (failed) throw new ToolError(`not deleted: ${failed}`)
        return complete({ eventId: id, deleted: true, ...scheduling })
      },
    },
  ])
}

const CARD_PROPERTIES = ['id', 'name', 'emails', 'phones', 'organizations', 'notes']

const cardView = (c: Record<string, unknown>) => {
  const name = c.name as { full?: string; components?: { value: string }[] } | undefined
  const values = <T>(k: string, f: (v: T) => unknown) => Object.values((c[k] as Record<string, T>) ?? {}).map(f)
  return {
    id: c.id,
    name: name?.full ?? name?.components?.map((x) => x.value).join(' ') ?? null,
    emails: values<{ address: string }>('emails', (e) => e.address),
    phones: values<{ number: string }>('phones', (p) => p.number),
    organizations: values<{ name?: string }>('organizations', (o) => o.name ?? null),
    notes: values<{ note: string }>('notes', (n) => n.note),
  }
}

function cardObject(args: Record<string, unknown>): Record<string, unknown> {
  const o: Record<string, unknown> = {}
  const keyed = (items: unknown, f: (v: string) => Record<string, unknown>, prefix: string) =>
    Object.fromEntries((items as string[]).map((v, i) => [`${prefix}${i + 1}`, f(v)]))
  if (typeof args.name === 'string') o.name = { '@type': 'Name', full: args.name }
  if (Array.isArray(args.emails))
    o.emails = keyed(args.emails, (address) => ({ '@type': 'EmailAddress', address }), 'e')
  if (Array.isArray(args.phones)) o.phones = keyed(args.phones, (number) => ({ '@type': 'Phone', number }), 'p')
  if (typeof args.organization === 'string')
    o.organizations = args.organization ? { o1: { '@type': 'Organization', name: args.organization } } : null
  if (typeof args.notes === 'string') o.notes = args.notes ? { n1: { '@type': 'Note', note: args.notes } } : null
  return o
}

const CARD_FIELDS = {
  name: str('Full name', { maxLength: 500 }),
  emails: list('Email addresses (replaces the list)'),
  phones: list('Phone numbers (replaces the list)'),
  organization: str('Company', { maxLength: 500 }),
  notes: str('Notes', { maxLength: 10_000 }),
} satisfies Record<string, JsonSchema>

export function contactTools(backend: JmapBackend): Tool[] {
  const open = (ctx: ToolContext, args: Record<string, unknown>) => jmapFor(backend, ctx, args.account)
  return withAccount([
    {
      name: 'contacts_search',
      title: 'Search contacts',
      description: 'Find contacts by name, email address, phone or any text.',
      scope: 'contacts:read',
      annotations: read,
      inputSchema: {
        type: 'object',
        properties: {
          text: str('Text to find (empty lists every contact)', { maxLength: 500 }),
          limit: { type: 'integer', minimum: 1, maximum: 500 },
        },
        additionalProperties: false,
      },
      async run(args, ctx) {
        const limit = Math.min(Number(args.limit ?? ctx.limits.maxResults), ctx.limits.maxResults)
        const r = await open(ctx, args).run(USING.contacts, [
          [
            'ContactCard/query',
            {
              ...(typeof args.text === 'string' && args.text ? { filter: { text: args.text } } : {}),
              limit,
              calculateTotal: true,
            },
            'q',
          ],
          [
            'ContactCard/get',
            { '#ids': { resultOf: 'q', name: 'ContactCard/query', path: '/ids' }, properties: CARD_PROPERTIES },
            'g',
          ],
        ])
        return untrusted({
          total: get(r, 'q').total,
          contacts: (get(r, 'g').list as Record<string, unknown>[]).map(cardView),
        })
      },
    },
    {
      name: 'contacts_create',
      title: 'Create a contact',
      description: 'Add a contact to the default address book.',
      scope: 'contacts:write',
      annotations: write,
      inputSchema: { type: 'object', properties: CARD_FIELDS, required: ['name'], additionalProperties: false },
      async run(args, ctx) {
        const jmap = open(ctx, args)
        const books = get(
          await jmap.run(USING.contacts, [['AddressBook/get', { properties: ['id', 'isDefault'] }, 'b']]),
          'b',
        ).list as { id: string; isDefault?: boolean }[]
        const book = (books.find((b) => b.isDefault) ?? books[0])?.id
        if (!book) throw new ToolError('no address book')
        const r = await jmap.run(USING.contacts, [
          ['ContactCard/set', { create: { c: { addressBookIds: { [book]: true }, ...cardObject(args) } } }, 's'],
        ])
        const created = (get(r, 's').created as Record<string, { id: string }> | undefined)?.c
        if (!created) throw new ToolError(`not created: ${setErrors(get(r, 's'))}`)
        return complete({ contactId: created.id })
      },
    },
    {
      name: 'contacts_update',
      title: 'Change a contact',
      description: 'Change a contact; lists given replace the stored ones.',
      scope: 'contacts:write',
      annotations: { ...write, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: { contactId: str('Contact id', { maxLength: 255 }), ...CARD_FIELDS },
        required: ['contactId'],
        additionalProperties: false,
      },
      async run(args, ctx) {
        const patch = cardObject(args)
        if (!Object.keys(patch).length) throw new ToolError('nothing to change')
        const r = await open(ctx, args).run(USING.contacts, [
          ['ContactCard/set', { update: { [args.contactId as string]: patch } }, 's'],
        ])
        const failed = setErrors(get(r, 's'))
        if (failed) throw new ToolError(`not updated: ${failed}`)
        return complete({ contactId: args.contactId, updated: true })
      },
    },
  ])
}

type StoredScript = { id: string; name: string; blobId: string; isActive: boolean }

/** Compiles Sieve source; a syntax error becomes a tool error with its line. */
function compiled(source: string, label = ''): CompiledScript {
  const c = compile(source)
  if (!c.ok) throw new ToolError(`invalid Sieve${label}: line ${c.error.line}: ${c.error.message}`)
  return c.script
}

/**
 * Refuses a script that can send mail: the script itself and every personal script it includes,
 * read from the store, or the new source when it includes the script being written. Global scripts are the
 * operator's and are not followed.
 */
async function refuseSending(
  jmap: Jmap,
  all: readonly StoredScript[],
  name: string,
  script: CompiledScript,
): Promise<void> {
  const seen = new Set([name])
  const queue: { label: string; script: CompiledScript }[] = [{ label: '', script }]
  for (let item = queue.shift(); item; item = queue.shift()) {
    const use = sendingCommands(item.script)[0]
    if (use)
      throw new ToolError(
        `refused: "${use.command}" on line ${use.pos.line}${item.label} sends mail; a script that can send mail (redirect, vacation, notify, reject, ereject) needs the mail:send scope. Nothing was saved.`,
      )
    for (const inc of includedScripts(item.script)) {
      if (inc.location !== 'personal' || seen.has(inc.name)) continue
      seen.add(inc.name)
      const stored = all.find((s) => s.name === inc.name)
      if (!stored) continue
      const r = await jmap.run(USING.sieve, [['Blob/get', { ids: [stored.blobId], properties: ['data:asText'] }, 'b']])
      const source = (get(r, 'b').list as { 'data:asText'?: string }[])[0]?.['data:asText'] ?? ''
      queue.push({
        label: ` of included script "${inc.name}"`,
        script: compiled(source, ` in included script "${inc.name}"`),
      })
    }
  }
}

export function filterTools(backend: JmapBackend): Tool[] {
  const open = (ctx: ToolContext) => jmapFor(backend, ctx)
  const scripts = async (jmap: Jmap) =>
    get(await jmap.run(USING.sieve, [['SieveScript/get', {}, 's']]), 's').list as StoredScript[]
  return [
    {
      name: 'filters_get',
      title: 'Read mail filters',
      description:
        'The Sieve scripts (RFC 5228) that sort incoming mail, and the source of the active one (or of `name`).',
      scope: 'filters:write',
      annotations: read,
      inputSchema: {
        type: 'object',
        properties: { name: str('A script name (default: the active script)', { maxLength: 512 }) },
        additionalProperties: false,
      },
      async run(args, ctx) {
        const jmap = open(ctx)
        const all = await scripts(jmap)
        const pick = typeof args.name === 'string' ? all.find((s) => s.name === args.name) : all.find((s) => s.isActive)
        if (typeof args.name === 'string' && !pick) throw new ToolError(`no script ${args.name}`)
        let source: string | null = null
        if (pick) {
          const r = await jmap.run(USING.sieve, [
            ['Blob/get', { ids: [pick.blobId], properties: ['data:asText'] }, 'b'],
          ])
          source = (get(r, 'b').list as { 'data:asText'?: string }[])[0]?.['data:asText'] ?? null
        }
        return complete({
          scripts: all.map((s) => ({ name: s.name, active: s.isActive })),
          name: pick?.name ?? null,
          source,
        })
      },
    },
    {
      name: 'filters_update',
      title: 'Change mail filters',
      description:
        'Replace a Sieve script (default: the active one, or "haraka-mcp" when none) with new source, after validation, and activate it. A script that can send mail (redirect, vacation, notify, reject, ereject), also through include, is refused unless the client holds mail:send.',
      scope: 'filters:write',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          source: str('The whole Sieve script', { maxLength: 1_000_000 }),
          name: str('Script name', { maxLength: 512 }),
        },
        required: ['source'],
        additionalProperties: false,
      },
      async run(args, ctx) {
        const jmap = open(ctx)
        const all = await scripts(jmap)
        const target =
          typeof args.name === 'string' ? all.find((s) => s.name === args.name) : all.find((s) => s.isActive)
        const name = typeof args.name === 'string' ? args.name : (target?.name ?? 'haraka-mcp')
        const script = compiled(args.source as string)
        if (!ctx.caller.scopes.has('mail:send')) await refuseSending(jmap, all, name, script)
        const u = await jmap.run(USING.sieve, [
          [
            'Blob/upload',
            { create: { b: { data: [{ 'data:asText': args.source }], type: 'application/sieve' } } },
            'u',
          ],
        ])
        const blobId = (get(u, 'u').created as Record<string, { id: string }> | undefined)?.b?.id
        if (!blobId) throw new ToolError(`not saved: ${setErrors(get(u, 'u'))}`)
        const set = target
          ? { update: { [target.id]: { blobId } }, onSuccessActivateScript: target.id }
          : { create: { s: { name, blobId } }, onSuccessActivateScript: '#s' }
        const s = get(await jmap.run(USING.sieve, [['SieveScript/set', set, 's']]), 's')
        const failed = setErrors(s)
        if (failed) throw new ToolError(`not saved: ${failed}`)
        return complete({ name, active: true })
      },
    },
  ]
}
