import type {
  AlarmTrigger,
  CalendarComponent,
  CollectionKind,
  InstanceSpan,
  JCalProperty,
  ParsedCalendar,
  ParsedCard,
  ParsedObject,
  Span,
} from 'haraka-suite/groupware'

/**
 * A tiny iCalendar/vCard writer and reader for the store kit, standing in for the groupware codecs and the recurrence expander: one
 * component, UTC or floating DATE-TIMEs, absolute alarm triggers, and a non-recurring expander (an RRULE is recorded
 * and leaves the end open, but only the first instance is indexed).
 */
export interface EventSpec {
  readonly uid: string
  readonly component?: CalendarComponent
  readonly summary?: string
  /** Epoch ms; null: no DTSTART. */
  readonly start?: number | null
  readonly end?: number
  readonly floating?: boolean
  readonly rrule?: string
  /** Absolute triggers, epoch ms. */
  readonly alarms?: readonly number[]
  readonly organizer?: string
  readonly attendees?: readonly string[]
}

export interface CardSpec {
  readonly uid?: string
  readonly fn: string
  readonly emails?: readonly string[]
}

/** The default test window: 2025-01-01 to 2028-01-01 UTC. */
export const WINDOW: Span = { start: Date.UTC(2025, 0, 1), end: Date.UTC(2028, 0, 1) }

const stamp = (t: number, floating = false) =>
  `${new Date(t)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, '')}${floating ? '' : 'Z'}`

function epoch(value: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/.exec(value) as RegExpExecArray
  return Date.UTC(
    +(m[1] as string),
    +(m[2] as string) - 1,
    +(m[3] as string),
    +(m[4] as string),
    +(m[5] as string),
    +(m[6] as string),
  )
}

export function eventText(e: EventSpec): string {
  const comp = e.component ?? 'VEVENT'
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Haraka//store kit//EN', `BEGIN:${comp}`, `UID:${e.uid}`]
  const start = e.start === undefined ? Date.UTC(2026, 2, 2, 10) : e.start
  if (start !== null) {
    lines.push(`DTSTART:${stamp(start, e.floating)}`)
    lines.push(`DTEND:${stamp(e.end ?? start + 3_600_000, e.floating)}`)
  }
  if (e.rrule) lines.push(`RRULE:${e.rrule}`)
  if (e.summary) lines.push(`SUMMARY:${e.summary}`)
  if (e.organizer) lines.push(`ORGANIZER:mailto:${e.organizer}`)
  for (const a of e.attendees ?? []) lines.push(`ATTENDEE:mailto:${a}`)
  for (const at of e.alarms ?? [])
    lines.push('BEGIN:VALARM', `TRIGGER;VALUE=DATE-TIME:${stamp(at)}`, 'ACTION:DISPLAY', 'END:VALARM')
  lines.push(`END:${comp}`, 'END:VCALENDAR', '')
  return lines.join('\r\n')
}

export function cardText(c: CardSpec): string {
  const lines = ['BEGIN:VCARD', 'VERSION:4.0', `FN:${c.fn}`]
  if (c.uid) lines.push(`UID:${c.uid}`)
  for (const e of c.emails ?? []) lines.push(`EMAIL:${e}`)
  lines.push('END:VCARD', '')
  return lines.join('\r\n')
}

function lines(bytes: Uint8Array): [string, string][] {
  return new TextDecoder()
    .decode(bytes)
    .split('\r\n')
    .filter(Boolean)
    .map((l) => {
      const colon = l.indexOf(':')
      return [l.slice(0, colon).split(';')[0] as string, l.slice(colon + 1)]
    })
}

const prop = (name: string, value: string): JCalProperty => [name.toLowerCase(), {}, 'unknown', value]

export function parseEvent(bytes: Uint8Array, window: Span = WINDOW): ParsedCalendar {
  const props = lines(bytes)
  const get = (n: string) => props.find(([k]) => k === n)?.[1]
  const component = props.filter(([k]) => k === 'BEGIN')[1]?.[1] as CalendarComponent
  const dtstart = get('DTSTART')
  const start = dtstart === undefined ? null : epoch(dtstart)
  const rrule = get('RRULE')
  const end = start === null ? null : epoch(get('DTEND') as string)
  const instances: InstanceSpan[] =
    start !== null && (end as number) > window.start && start < window.end
      ? [{ start, end: end as number, recurrenceId: null, overridden: false, freeBusy: 'BUSY' }]
      : []
  const alarms: AlarmTrigger[] = props
    .filter(([k]) => k === 'TRIGGER')
    .map(([, v], i) => ({ at: epoch(v), alertId: `a${i + 1}`, recurrenceId: null, action: 'display' }))
    .filter((a) => a.at >= window.start && a.at < window.end)
  const organizer = get('ORGANIZER')?.toLowerCase() ?? null
  return {
    kind: 'calendar',
    index: {
      kind: 'calendar',
      uid: get('UID') as string,
      component,
      floating: dtstart !== undefined && !dtstart.endsWith('Z'),
      start,
      end: rrule ? null : end,
      recurrence: rrule ? { rules: [rrule], rdates: 0, exdates: 0, overrides: [], until: null } : null,
      window,
      instances,
      alarms,
      organizer,
      attendees: props.filter(([k]) => k === 'ATTENDEE').map(([, v]) => v.toLowerCase()),
      sequence: 0,
      status: null,
      scheduling: organizer !== null,
      text: (get('SUMMARY') ?? '').toLowerCase(),
    },
    ical: ['vcalendar', [], [[component.toLowerCase(), props.map(([k, v]) => prop(k, v)), []]]],
    events: [],
  }
}

export function parseCard(bytes: Uint8Array, name: string): ParsedCard {
  const props = lines(bytes).filter(([k]) => k !== 'BEGIN' && k !== 'END')
  const get = (n: string) => props.find(([k]) => k === n)?.[1]
  const uid = get('UID')
  const fn = get('FN') as string
  const emails = props.filter(([k]) => k === 'EMAIL').map(([, v]) => v.toLowerCase())
  return {
    kind: 'addressbook',
    index: {
      kind: 'addressbook',
      uid: uid ?? name,
      version: '4.0',
      cardKind: 'individual',
      fullName: fn,
      emails,
      phones: [],
      members: [],
      text: [fn, ...emails].join('\n').toLowerCase(),
    },
    vcard: { version: '4.0', card: ['vcard', props.map(([k, v]) => prop(k, v))] },
    card: { '@type': 'Card', version: '2.0', ...(uid ? { uid } : {}) },
  }
}

/** `GroupwareServiceOptions.parse` for the kit. */
export function parseFixture(kind: CollectionKind, bytes: Uint8Array, name: string, window: Span | null): ParsedObject {
  return kind === 'calendar' ? parseEvent(bytes, window ?? WINDOW) : parseCard(bytes, name)
}

export function event(spec: EventSpec, window: Span = WINDOW): { bytes: Uint8Array; parsed: ParsedCalendar } {
  const bytes = new TextEncoder().encode(eventText(spec))
  return { bytes, parsed: parseEvent(bytes, window) }
}

export function card(spec: CardSpec, name = 'card.vcf'): { bytes: Uint8Array; parsed: ParsedCard } {
  const bytes = new TextEncoder().encode(cardText(spec))
  return { bytes, parsed: parseCard(bytes, name) }
}
