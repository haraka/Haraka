import { canonicalAddress } from 'haraka/idna'
import type { JCal, JCalComponent, JCalParameters, JCalProperty, JCalValue } from '#groupware'

/**
 * iTIP (RFC 5546) for implicit scheduling (RFC 6638 §3.2): what a change to a calendar object sends, and how a received
 * message changes a calendar object. Pure functions over jCal; the scheduler serialises and delivers.
 */

export type ScheduleMethod = 'REQUEST' | 'CANCEL' | 'REPLY'

export interface SchedulingMessage {
  readonly method: ScheduleMethod
  /** Normalised cal-addresses (`mailto:` lower-cased). */
  readonly recipients: readonly string[]
  readonly ical: JCal
}

const SCHEDULED = new Set(['vevent', 'vtodo', 'vjournal'])
/** Parameters only the scheduling server or the stored copy may carry (RFC 6638 §7). */
const SERVER_PARAMS = ['schedule-status', 'schedule-force-send']

/**
 * A cal-address in one canonical form: `mailto:` and its address in the directory's spelling (lower-case, A-label
 * domain), the rest lower-cased and trimmed.
 */
export function calAddress(value: JCalValue | undefined): string {
  const s = String(value ?? '').trim()
  if (!/^mailto:/i.test(s)) return s.toLowerCase()
  const address = s.slice(7)
  return `mailto:${canonicalAddress(address) ?? address.toLowerCase()}`
}

const param = (p: JCalProperty, name: string): string | undefined => {
  const v = p[1][name]
  return v === undefined ? undefined : String(Array.isArray(v) ? v[0] : v).toUpperCase()
}

const props = (c: JCalComponent, name: string) => c[1].filter((p) => p[0] === name)
const prop = (c: JCalComponent, name: string) => c[1].find((p) => p[0] === name)

/** The components iTIP is about: VEVENT, VTODO, VJOURNAL (the master and its overrides). */
export const scheduledComponents = (ical: JCal): JCalComponent[] => ical[2].filter((c) => SCHEDULED.has(c[0]))

/** The ORGANIZER of an object, or null when it is not a scheduling object (RFC 6638 §3.1). */
export function organizerOf(ical: JCal): { address: string; agent: string } | null {
  for (const c of scheduledComponents(ical)) {
    const o = prop(c, 'organizer')
    if (o) return { address: calAddress(o[3]), agent: param(o, 'schedule-agent') ?? 'SERVER' }
  }
  return null
}

export interface Attendee {
  readonly address: string
  readonly partstat: string
  /** SCHEDULE-AGENT (RFC 6638 §7.1); SERVER when absent. */
  readonly agent: string
  readonly forceSend: string | undefined
  /** SCHEDULE-STATUS (RFC 6638 §7.3) of the organizer's copy: how its last message to this attendee went. */
  readonly status: string | undefined
  /** PARTSTAT, ROLE, RSVP, CUTYPE and SCHEDULE-AGENT, defaults filled in: what SCHEDULE-FORCE-SEND compares. */
  readonly participation: string
}

/**
 * The ATTENDEE parameters (RFC 5545 §3.2) and their defaults that make a participation; any other one (CN, X-…) can
 * change on every PUT, so it does not make a forced resend.
 */
const PARTICIPATION = [
  ['partstat', 'NEEDS-ACTION'],
  ['role', 'REQ-PARTICIPANT'],
  ['rsvp', 'FALSE'],
  ['cutype', 'INDIVIDUAL'],
  ['schedule-agent', 'SERVER'],
] as const

/** The attendees of each component, by RECURRENCE-ID (`''` for the master). */
export function attendeesByComponent(ical: JCal): Map<string, Map<string, Attendee>> {
  const out = new Map<string, Map<string, Attendee>>()
  for (const c of scheduledComponents(ical)) {
    const m = new Map<string, Attendee>()
    for (const a of props(c, 'attendee')) {
      const address = calAddress(a[3])
      m.set(address, {
        address,
        partstat: param(a, 'partstat') ?? 'NEEDS-ACTION',
        agent: param(a, 'schedule-agent') ?? 'SERVER',
        forceSend: param(a, 'schedule-force-send'),
        status: param(a, 'schedule-status'),
        participation: PARTICIPATION.map(([name, absent]) => param(a, name) ?? absent).join(';'),
      })
    }
    out.set(ridOf(c), m)
  }
  return out
}

/** Every attendee address of an object. */
export function attendeesOf(ical: JCal): Map<string, Attendee> {
  const out = new Map<string, Attendee>()
  for (const m of attendeesByComponent(ical).values()) for (const [k, v] of m) if (!out.has(k)) out.set(k, v)
  return out
}

const ridOf = (c: JCalComponent) => String(prop(c, 'recurrence-id')?.[3] ?? '')

const withoutParams = (p: JCalProperty, names: readonly string[]): JCalProperty => {
  const params: Record<string, string | readonly string[]> = {}
  for (const [k, v] of Object.entries(p[1])) if (!names.includes(k)) params[k] = v
  return [p[0], params as JCalParameters, p[2], ...p.slice(3)] as unknown as JCalProperty
}

const withParam = (p: JCalProperty, name: string, value: string): JCalProperty =>
  [p[0], { ...p[1], [name]: value }, p[2], ...p.slice(3)] as unknown as JCalProperty

const withMethod = (ical: JCal, method: ScheduleMethod, comps: readonly JCalComponent[]): JCal => [
  'vcalendar',
  [...ical[1].filter((p) => p[0] !== 'method'), ['method', {}, 'text', method]],
  comps,
]

const timezones = (ical: JCal) => ical[2].filter((c) => c[0] === 'vtimezone')

/**
 * The content that decides whether every attendee must be told: everything but DTSTAMP, alarms and the attendee list
 * (added attendees get a REQUEST, removed ones a CANCEL, the others nothing).
 */
function significant(ical: JCal): string {
  return JSON.stringify(
    scheduledComponents(ical).map((c) => [
      c[0],
      c[1]
        .filter((p) => !['dtstamp', 'last-modified', 'attendee'].includes(p[0]) && !p[0].startsWith('x-'))
        .map((p) => withoutParams(p, SERVER_PARAMS)),
      c[2].filter((s) => s[0] !== 'valarm'),
    ]),
  )
}

/** RFC 5546 §3.2.2 REQUEST: the organizer's components without alarms or server-only parameters. */
export function requestFor(ical: JCal): JCal {
  const clean = (c: JCalComponent): JCalComponent => [
    c[0],
    c[1].map((p) => (p[0] === 'attendee' || p[0] === 'organizer' ? withoutParams(p, SERVER_PARAMS) : p)),
    c[2].filter((s) => s[0] !== 'valarm'),
  ]
  return withMethod(ical, 'REQUEST', [...timezones(ical), ...scheduledComponents(ical).map(clean)])
}

/** RFC 5546 §3.2.5 CANCEL of the whole object for `recipients`. */
export function cancelFor(ical: JCal, recipients: readonly string[], now: string): JCal {
  const comps = scheduledComponents(ical)
  const master = comps.find((c) => ridOf(c) === '') ?? (comps[0] as JCalComponent)
  const keep = ['uid', 'organizer', 'sequence', 'dtstart', 'summary']
  const wanted = new Set(recipients)
  const body: JCalProperty[] = [
    ['dtstamp', {}, 'date-time', now],
    ...master[1]
      .filter((p) => keep.includes(p[0]))
      .map((p) => (p[0] === 'organizer' ? withoutParams(p, SERVER_PARAMS) : p)),
    ...props(master, 'attendee')
      .filter((a) => wanted.has(calAddress(a[3])))
      .map((a) => withoutParams(a, SERVER_PARAMS)),
    ['status', {}, 'text', 'CANCELLED'],
  ]
  return withMethod(ical, 'CANCEL', [...timezones(ical), [master[0], body, []]])
}

/** RFC 5546 §3.2.3 REPLY: each component with `me` as its only attendee. */
export function replyFor(ical: JCal, me: string, now: string, partstat?: string): JCal {
  const keep = ['uid', 'organizer', 'sequence', 'recurrence-id', 'dtstart', 'dtend', 'duration', 'due', 'summary']
  const comps: JCalComponent[] = []
  for (const c of scheduledComponents(ical)) {
    const mine = props(c, 'attendee').find((a) => calAddress(a[3]) === me)
    if (!mine) continue
    const attendee = withoutParams(partstat ? withParam(mine, 'partstat', partstat) : mine, [...SERVER_PARAMS, 'rsvp'])
    comps.push([
      c[0],
      [
        ['dtstamp', {}, 'date-time', now],
        ...c[1]
          .filter((p) => keep.includes(p[0]))
          .map((p) => (p[0] === 'organizer' ? withoutParams(p, SERVER_PARAMS) : p)),
        attendee,
      ],
      [],
    ])
  }
  return withMethod(ical, 'REPLY', [...timezones(ical), ...comps])
}

export interface SchedulingPlan {
  readonly role: 'organizer' | 'attendee' | null
  readonly messages: readonly SchedulingMessage[]
}

/**
 * RFC 6638 §3.2 implicit scheduling: the iTIP messages a change by the user `me` (their cal-addresses) sends. The
 * organizer sends REQUEST to the attendees when the significant content changed (or to new ones only), CANCEL to
 * removed ones and to everyone on delete; an attendee sends REPLY when their PARTSTAT changed, and DECLINED on delete.
 * SCHEDULE-AGENT other than SERVER skips a participant; SCHEDULE-FORCE-SEND forces the message.
 */
/**
 * The attendees an event invites, for the attendee limit of CalDAV and JMAP alike: each address once across the master
 * and its overrides, but the organizer's, once. Repeats within one component each count: listing one address many
 * times stores as much as listing many.
 */
export function inviteeCount(ical: JCal): number {
  const organizer = organizerOf(ical)?.address
  const known = new Set<string>()
  let count = 0
  let excluded = false
  for (const c of scheduledComponents(ical)) {
    const here: string[] = []
    for (const a of props(c, 'attendee')) {
      const address = calAddress(a[3])
      if (known.has(address)) continue
      here.push(address)
      if (!excluded && address === organizer) excluded = true
      else count++
    }
    for (const address of here) known.add(address)
  }
  return count
}

/**
 * Whether a write takes an event the account organizes past `max` invitees (`inviteeCount`), CalDAV's and JMAP's one
 * rule; `owner` are the account owner's cal-addresses. Only the organizer's copy invites, so only it is capped: an
 * attendee's own copy of someone's larger meeting sends nothing but its REPLY. Only growth is refused: an attendee
 * answering, or an organizer changing an event stored before the limit, adds nobody.
 */
export function growsPast(before: JCal | null, after: JCal, max: number, owner: readonly string[]): boolean {
  const organizer = organizerOf(after)?.address
  if (organizer === undefined || !owner.some((a) => calAddress(a) === organizer)) return false
  const n = inviteeCount(after)
  return n > max && n > (before ? inviteeCount(before) : 0)
}

/** The SCHEDULE-STATUS of each attendee of an organizer's copy. */
export function scheduleStatuses(ical: JCal): Map<string, string> {
  const out = new Map<string, string>()
  for (const a of attendeesOf(ical).values()) if (a.status !== undefined) out.set(a.address, a.status)
  return out
}

export function planChange(
  before: JCal | null,
  after: JCal | null,
  me: readonly string[],
  now: string,
): SchedulingPlan {
  const object = after ?? before
  const organizer = object && organizerOf(object)
  if (!organizer) return { role: null, messages: [] }
  const mine = new Set(me.map(calAddress))
  const served = (a: Attendee) => a.agent === 'SERVER' && !mine.has(a.address) && a.address !== organizer.address
  if (mine.has(organizer.address)) {
    if (organizer.agent !== 'SERVER') return { role: 'organizer', messages: [] }
    const old = before ? attendeesOf(before) : new Map<string, Attendee>()
    // a CANCEL to an attendee whose invitation was refused (3.x, 5.x) would be the first mail it gets
    const invited = (a: Attendee) => served(a) && (a.status === undefined || /^[12]\./.test(a.status))
    if (after === null)
      return { role: 'organizer', messages: cancel(before as JCal, [...old.values()].filter(invited), now) }
    const current = [...attendeesOf(after).values()].filter(served)
    const removed = [...old.values()].filter((a) => invited(a) && !current.some((c) => c.address === a.address))
    const changed = before === null || significant(before) !== significant(after)
    // a forced resend of an unchanged invitation is a free mail per PUT: it needs a changed participation
    // new to the server's scheduling (added, or SCHEDULE-AGENT now SERVER): never invited by it yet
    const told = current.filter((a) => {
      const was = old.get(a.address)
      return (
        changed ||
        was === undefined ||
        !served(was) ||
        (a.forceSend === 'REQUEST' && was.participation !== a.participation)
      )
    })
    const messages: SchedulingMessage[] = []
    if (told.length)
      messages.push({ method: 'REQUEST', recipients: told.map((a) => a.address), ical: requestFor(after) })
    messages.push(...cancel(before as JCal, removed, now))
    return { role: 'organizer', messages }
  }
  const self = [...attendeesOf(object).values()].find((a) => mine.has(a.address))
  if (!self || organizer.agent !== 'SERVER') return { role: self ? 'attendee' : null, messages: [] }
  const reply = (ical: JCal, partstat?: string): SchedulingPlan => ({
    role: 'attendee',
    messages: [{ method: 'REPLY', recipients: [organizer.address], ical: replyFor(ical, self.address, now, partstat) }],
  })
  if (after === null) return reply(before as JCal, 'DECLINED')
  const was = before ? attendeesByComponent(before) : new Map<string, Map<string, Attendee>>()
  const changed = before === null || significant(before) !== significant(after)
  const moved = [...attendeesByComponent(after)].some(([rid, m]) => {
    const a = m.get(self.address)
    const prior = was.get(rid)?.get(self.address)
    if (a === undefined) return false
    if (prior?.partstat !== a.partstat) return true
    return a.forceSend === 'REPLY' && (changed || prior?.participation !== a.participation)
  })
  return moved ? reply(after) : { role: 'attendee', messages: [] }
}

const cancel = (ical: JCal, attendees: readonly Attendee[], now: string): SchedulingMessage[] =>
  attendees.length
    ? [
        {
          method: 'CANCEL',
          recipients: attendees.map((a) => a.address),
          ical: cancelFor(
            ical,
            attendees.map((a) => a.address),
            now,
          ),
        },
      ]
    : []

/**
 * RFC 5545 §3.2.18 SENT-BY: a delegate sends for the owner (`owner`, its cal-addresses), so the owner's ORGANIZER or
 * ATTENDEE properties name the delegate as the sender.
 */
export function withSentBy(ical: JCal, owner: readonly string[], sentBy: string): JCal {
  const mine = new Set(owner.map(calAddress))
  const fix = (p: JCalProperty): JCalProperty =>
    (p[0] === 'organizer' || p[0] === 'attendee') && mine.has(calAddress(p[3])) ? withParam(p, 'sent-by', sentBy) : p
  return [ical[0], ical[1], ical[2].map((c) => (SCHEDULED.has(c[0]) ? [c[0], c[1].map(fix), c[2]] : c))]
}

/**
 * Sets SCHEDULE-STATUS on the organizer's copy (RFC 6638 §7.3) and drops SCHEDULE-FORCE-SEND (§7.2). `authoritative`:
 * `status` holds every attendee's, and a client's own SCHEDULE-STATUS is dropped.
 */
export function withScheduleStatus(ical: JCal, status: ReadonlyMap<string, string>, authoritative = false): JCal {
  const fix = (p: JCalProperty): JCalProperty => {
    if (p[0] !== 'attendee' && p[0] !== 'organizer') return p
    const clean = withoutParams(
      p,
      authoritative && p[0] === 'attendee' ? ['schedule-force-send', 'schedule-status'] : ['schedule-force-send'],
    )
    const s = p[0] === 'attendee' ? status.get(calAddress(p[3])) : undefined
    return s ? withParam(clean, 'schedule-status', s) : clean
  }
  return [ical[0], ical[1], ical[2].map((c) => (SCHEDULED.has(c[0]) ? [c[0], c[1].map(fix), c[2]] : c))]
}

/**
 * RFC 5546 §3.2.3 REPLY applied to the organizer's copy: each replied component's ATTENDEE gets the PARTSTAT and
 * SCHEDULE-STATUS 2.0. Components the reply names that the copy lacks (an instance never overridden) are skipped.
 * Null when `from` is not an attendee of any replied component.
 */
export function applyReply(organizerCopy: JCal, reply: JCal, from: string): JCal | null {
  const byRid = new Map<string, JCalProperty>()
  for (const c of scheduledComponents(reply)) {
    const a = props(c, 'attendee').find((x) => calAddress(x[3]) === from)
    if (a) byRid.set(ridOf(c), a)
  }
  let touched = false
  const comps = organizerCopy[2].map((c): JCalComponent => {
    if (!SCHEDULED.has(c[0])) return c
    const replied = byRid.get(ridOf(c)) ?? (ridOf(c) !== '' ? byRid.get('') : undefined)
    if (!replied) return c
    return [
      c[0],
      c[1].map((p) => {
        if (p[0] !== 'attendee' || calAddress(p[3]) !== from) return p
        touched = true
        const partstat = param(replied, 'partstat') ?? 'NEEDS-ACTION'
        return withParam(withParam(p, 'partstat', partstat), 'schedule-status', '2.0')
      }),
      c[2],
    ]
  })
  return touched ? [organizerCopy[0], organizerCopy[1], comps] : null
}

/**
 * RFC 5546 §3.2.2 REQUEST applied to the attendee's copy: the request's content without METHOD, keeping the attendee's
 * own alarms and, when the request leaves it unchanged (same SEQUENCE), their PARTSTAT.
 */
export function applyRequest(existing: JCal | null, request: JCal, me: string): JCal {
  const old = new Map(existing ? scheduledComponents(existing).map((c) => [ridOf(c), c]) : [])
  const comps = request[2].map((c): JCalComponent => {
    if (!SCHEDULED.has(c[0])) return c
    const prev = old.get(ridOf(c))
    if (!prev) return c
    const sameSequence = String(prop(prev, 'sequence')?.[3] ?? 0) === String(prop(c, 'sequence')?.[3] ?? 0)
    const mine = props(prev, 'attendee').find((a) => calAddress(a[3]) === me)
    const kept = mine && sameSequence ? param(mine, 'partstat') : undefined
    return [
      c[0],
      kept
        ? c[1].map((p) => (p[0] === 'attendee' && calAddress(p[3]) === me ? withParam(p, 'partstat', kept) : p))
        : c[1],
      [...c[2], ...prev[2].filter((s) => s[0] === 'valarm')],
    ]
  })
  return ['vcalendar', request[1].filter((p) => p[0] !== 'method'), comps]
}

/** RFC 5546 §3.2.5 CANCEL applied to the attendee's copy: every component STATUS:CANCELLED. */
export function applyCancel(existing: JCal): JCal {
  const cancelled = (c: JCalComponent): JCalComponent => [
    c[0],
    [...c[1].filter((p) => p[0] !== 'status'), ['status', {}, 'text', 'CANCELLED']],
    c[2],
  ]
  return [existing[0], existing[1], existing[2].map((c) => (SCHEDULED.has(c[0]) ? cancelled(c) : c))]
}

/** The SEQUENCE of an object's master component. */
export function sequenceOf(ical: JCal): number {
  const master = scheduledComponents(ical).find((c) => ridOf(c) === '')
  return Number(master && prop(master, 'sequence')?.[3]) || 0
}

/** The UID of an object. */
export const uidOf = (ical: JCal): string =>
  String(prop(scheduledComponents(ical)[0] ?? ['', [], []], 'uid')?.[3] ?? '')
