import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fc from 'fast-check'
import type { Card, JCal, JCalComponent, JCalProperty, JSCalendarEvent } from '@haraka/groupware'
import {
  fromJSCalendar,
  fromJSContact,
  intlTimeZones,
  parseICalendar,
  parseVCard,
  serializeICalendar,
  serializeVCard,
  toJSCalendar,
  toJSContact,
  vtimezone,
} from '@haraka/groupware'
import { contains, sameTree } from './support/codec.ts'

/** Round-trip properties on generated input (09 §7 D1 oracle): parse → serialise → parse is the identity. */
const pad = (n: number, w = 2) => String(n).padStart(w, '0')
const textUnit = fc.constantFrom('a', 'B', ' ', ',', ';', ':', '\\', '"', '^', '\n', 'é', '€', '😀', '\t')
const text = fc.string({ unit: textUnit, maxLength: 90 })
const date = fc
  .record({
    y: fc.integer({ min: 1900, max: 2100 }),
    m: fc.integer({ min: 1, max: 12 }),
    d: fc.integer({ min: 1, max: 28 }),
  })
  .map((v) => `${pad(v.y, 4)}-${pad(v.m)}-${pad(v.d)}`)
const time = fc
  .record({
    h: fc.integer({ min: 0, max: 23 }),
    m: fc.integer({ min: 0, max: 59 }),
    s: fc.integer({ min: 0, max: 59 }),
  })
  .map((v) => `${pad(v.h)}:${pad(v.m)}:${pad(v.s)}`)
const dateTime = fc.tuple(date, time, fc.boolean()).map(([d, t, z]) => `${d}T${t}${z ? 'Z' : ''}`)
const duration = fc
  .tuple(fc.integer({ min: 0, max: 30 }), fc.integer({ min: 0, max: 86399 }), fc.boolean())
  .map(([d, s, neg]) => {
    const t = `${Math.floor(s / 3600) ? `${Math.floor(s / 3600)}H` : ''}${Math.floor((s % 3600) / 60) ? `${Math.floor((s % 3600) / 60)}M` : ''}${s % 60 ? `${s % 60}S` : ''}`
    const body = `${d ? `${d}D` : ''}${t ? `T${t}` : ''}`
    return `${neg ? '-' : ''}P${body || 'T0S'}`
  })
const paramValue = fc.string({ unit: textUnit.filter((c) => c !== '\t'), minLength: 1, maxLength: 20 })
const params = fc.dictionary(
  fc.constantFrom('x-a', 'x-b', 'cn', 'language'),
  fc.oneof(paramValue, fc.array(paramValue, { minLength: 2, maxLength: 3 })),
  { maxKeys: 2 },
)
const recur = fc.record(
  {
    freq: fc.constantFrom('DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'),
    interval: fc.integer({ min: 2, max: 9 }),
    count: fc.integer({ min: 1, max: 99 }),
    byday: fc.oneof(fc.constantFrom('MO', '-1SU', '2TU'), fc.constant(['MO', 'WE'])),
    bymonth: fc.oneof(fc.integer({ min: 1, max: 12 }), fc.constant([1, 6])),
    bysetpos: fc.integer({ min: -3, max: 3 }).filter((n) => n !== 0),
  },
  { requiredKeys: ['freq'] },
)

const icalProp: fc.Arbitrary<JCalProperty> = fc.oneof(
  fc
    .tuple(fc.constantFrom('summary', 'description', 'location', 'x-text'), params, text)
    .map(([n, p, v]) => [n, p, n === 'x-text' ? 'text' : 'text', v] as JCalProperty),
  fc
    .tuple(
      params,
      fc.array(
        text.filter((t) => t !== ''),
        { minLength: 1, maxLength: 4 },
      ),
    )
    .map(([p, vs]) => ['categories', p, 'text', ...vs] as JCalProperty),
  dateTime.map((v) => ['dtstart', {}, 'date-time', v] as JCalProperty),
  date.map((v) => ['dtstart', {}, 'date', v] as JCalProperty),
  fc.array(dateTime, { minLength: 1, maxLength: 3 }).map((vs) => ['exdate', {}, 'date-time', ...vs] as JCalProperty),
  fc
    .tuple(
      dateTime.map((v) => v.replace(/Z?$/, 'Z')),
      duration.filter((d) => !d.startsWith('-')),
    )
    .map(([s, d]) => ['rdate', {}, 'period', [s, d]] as JCalProperty),
  duration.map((v) => ['duration', {}, 'duration', v] as JCalProperty),
  recur.map((v) => ['rrule', {}, 'recur', v] as JCalProperty),
  fc.integer({ min: -1000, max: 1000 }).map((v) => ['x-int', {}, 'integer', v] as JCalProperty),
  fc.boolean().map((v) => ['x-bool', {}, 'boolean', v] as JCalProperty),
  fc
    .tuple(fc.integer({ min: -90, max: 90 }), fc.integer({ min: -180, max: 180 }))
    .map(([a, b]) => ['geo', {}, 'float', [a / 2, b / 4]] as JCalProperty),
  fc.webUrl().map((v) => ['url', {}, 'uri', v] as JCalProperty),
  fc
    .string({ unit: fc.constantFrom('a', ';', ',', ':', '\\'), maxLength: 20 })
    .map((v) => ['x-raw', {}, 'unknown', v] as JCalProperty),
)

describe('round-trip properties', () => {
  it('iCalendar: parse(serialise(tree)) = tree', () => {
    fc.assert(
      fc.property(fc.array(icalProp, { maxLength: 12 }), (props) => {
        const tree: JCal = [
          'vcalendar',
          [['version', {}, 'text', '2.0']],
          [['vevent', [['uid', {}, 'text', 'u'], ...props], [['valarm', props.slice(0, 2), []]]]],
        ]
        const again = parseICalendar(serializeICalendar(tree))
        assert.ok(sameTree(again, normalText(tree)), `${JSON.stringify(again)}\n${JSON.stringify(tree)}`)
      }),
      { numRuns: 300 },
    )
  })

  it('vCard: parse(serialise(tree)) = tree, in both versions where 4.0 forms survive 3.0', () => {
    const vprop = fc.oneof(
      fc
        .tuple(fc.constantFrom('fn', 'note', 'title', 'x-text'), text)
        .map(([n, v]) => [n, {}, 'text', v] as JCalProperty),
      fc
        .array(
          fc.oneof(
            text,
            fc.array(
              text.filter((t) => t !== ''),
              { minLength: 2, maxLength: 3 },
            ),
          ),
          { minLength: 5, maxLength: 7 },
        )
        .map((v) => ['n', {}, 'text', v] as JCalProperty),
      fc
        .tuple(
          fc.constantFrom('home', 'work', ['work', 'voice']),
          text.filter((t) => t !== ''),
        )
        .map(([type, v]) => ['tel', { type }, 'text', v] as JCalProperty),
      date.map((v) => ['bday', {}, 'date-and-or-time', v] as JCalProperty),
      fc
        .array(
          text.filter((t) => t !== ''),
          { minLength: 1, maxLength: 3 },
        )
        .map((vs) => ['categories', {}, 'text', ...vs] as JCalProperty),
    )
    fc.assert(
      fc.property(fc.array(vprop, { maxLength: 10 }), fc.constantFrom('3.0', '4.0'), (props, version) => {
        const doc = { version, card: ['vcard', [['version', {}, 'text', '4.0'], ...props]] } as const
        const again = parseVCard(serializeVCard(doc as never))
        assert.equal(again.version, version)
        assert.ok(
          sameTree(again.card, normalText(doc.card)),
          `${JSON.stringify(again.card)}\n${JSON.stringify(doc.card)}`,
        )
      }),
      { numRuns: 300 },
    )
  })

  const zone = fc.constantFrom(
    'Europe/Berlin',
    'America/New_York',
    'Asia/Kolkata',
    'Australia/Lord_Howe',
    'Etc/UTC',
    undefined,
  )
  const event = fc
    .record({
      start: fc
        .tuple(
          date.filter((d) => d >= '1971'),
          time,
        )
        .map(([d, t]) => `${d}T${t}`),
      timeZone: zone,
      duration: fc.constantFrom('PT1H', 'PT30M', 'P1DT2H', 'PT0S'),
      title: text,
      description: text,
      rule: fc.option(
        fc.record({ frequency: fc.constantFrom('daily', 'weekly'), count: fc.integer({ min: 1, max: 9 }) }),
      ),
      people: fc.uniqueArray(fc.constantFrom('a', 'b', 'c'), { maxLength: 3 }),
      alert: fc.option(fc.constantFrom('-PT15M', 'PT0S', '-P1D')),
      keywords: fc.uniqueArray(fc.constantFrom('x', 'y', 'z'), { maxLength: 3 }),
    })
    .map((g) => {
      const ev: Record<string, unknown> = {
        '@type': 'Event',
        uid: 'ev',
        updated: '2024-01-01T00:00:00Z',
        start: g.start,
        duration: g.duration,
        title: g.title,
        description: g.description,
      }
      if (g.timeZone) ev.timeZone = g.timeZone
      if (g.rule) ev.recurrenceRule = { '@type': 'RecurrenceRule', ...g.rule }
      if (g.people.length > 0) {
        ev.organizerCalendarAddress = `mailto:${g.people[0]}@example.org`
        ev.participants = Object.fromEntries(
          g.people.map((p, i) => [
            `p${p}`,
            {
              '@type': 'Participant',
              calendarAddress: `mailto:${p}@example.org`,
              name: p,
              ...(i === 0 ? { isOwner: true } : { participationStatus: 'tentative', expectReply: true }),
            },
          ]),
        )
      }
      if (g.alert)
        ev.alerts = {
          a1: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: g.alert }, action: 'display' },
        }
      if (g.keywords.length > 0) ev.keywords = Object.fromEntries(g.keywords.map((k) => [k, true]))
      return ev as unknown as JSCalendarEvent
    })

  it('JSCalendar: toJSCalendar(fromJSCalendar(event)) keeps every property', () => {
    fc.assert(
      fc.property(event, (ev) => {
        const [back] = toJSCalendar(parseICalendar(serializeICalendar(fromJSCalendar([ev])))).events
        const expected = { ...ev, title: norm(ev.title), description: norm(ev.description) } as Record<string, unknown>
        assert.equal(contains(normalIds(expected), normalIds(back as never)), null, JSON.stringify(back))
      }),
      { numRuns: 200 },
    )
  })

  const contact = fc
    .record({
      full: text,
      given: fc.option(text.filter((t) => t !== '')),
      emails: fc.array(fc.emailAddress(), { maxLength: 3 }),
      phones: fc.array(
        fc.record({ number: fc.stringMatching(/^\+[0-9]{4,10}$/), mobile: fc.boolean(), work: fc.boolean() }),
        { maxLength: 3 },
      ),
      org: fc.option(
        fc.tuple(
          text.filter((t) => t !== ''),
          fc.array(
            text.filter((t) => t !== ''),
            { maxLength: 2 },
          ),
        ),
      ),
      note: fc.option(text),
      label: fc.option(text.filter((t) => t !== '')),
    })
    .map((g) => {
      const c: Record<string, unknown> = {
        '@type': 'Card',
        version: '2.0',
        uid: 'urn:uuid:1',
        name: {
          '@type': 'Name',
          full: g.full,
          ...(g.given ? { components: [{ '@type': 'NameComponent', kind: 'given', value: g.given }] } : {}),
        },
      }
      if (g.emails.length)
        c.emails = Object.fromEntries(
          g.emails.map((a, i) => [
            `email${i + 1}`,
            { '@type': 'EmailAddress', address: a, ...(i === 0 && g.label ? { label: g.label } : {}) },
          ]),
        )
      if (g.phones.length)
        c.phones = Object.fromEntries(
          g.phones.map((p, i) => [
            `phone${i + 1}`,
            {
              '@type': 'Phone',
              number: p.number,
              ...(p.mobile ? { features: { mobile: true } } : {}),
              ...(p.work ? { contexts: { work: true } } : {}),
            },
          ]),
        )
      if (g.org)
        c.organizations = {
          org1: {
            '@type': 'Organization',
            name: g.org[0],
            ...(g.org[1].length ? { units: g.org[1].map((u) => ({ '@type': 'OrgUnit', name: u })) } : {}),
          },
        }
      if (g.note !== null) c.notes = { note1: { '@type': 'Note', note: g.note } }
      return c as unknown as Card
    })

  it('JSContact: toJSContact(fromJSContact(card)) keeps every property, through vCard 4.0 and 3.0', () => {
    fc.assert(
      fc.property(contact, fc.constantFrom('3.0', '4.0'), (card, version) => {
        const back = toJSContact(parseVCard(serializeVCard(fromJSContact(card, version))))
        assert.equal(contains(normText(card), back), null, JSON.stringify(back))
      }),
      { numRuns: 200 },
    )
  })

  it('generated VTIMEZONEs give the IANA offset at every instant of their range', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          'Europe/Berlin',
          'America/New_York',
          'Australia/Sydney',
          'Australia/Lord_Howe',
          'America/Sao_Paulo',
          'Europe/Moscow',
          'Asia/Tehran',
          'Africa/Casablanca',
          'Pacific/Apia',
          'Asia/Kolkata',
        ),
        fc.integer({ min: 1990, max: 2030 }),
        fc.integer({ min: 0, max: 8 }),
        fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { minLength: 20, maxLength: 20 }),
        (zone, year, span, samples) => {
          const from = Date.UTC(year, 0, 1)
          const to = Date.UTC(year + span, 11, 31)
          const vtz = vtimezone(zone, from, to)
          for (const f of samples) {
            const t = Math.floor(from + f * (to - from))
            assert.equal(
              offsetFromVtimezone(vtz, t),
              intlTimeZones.offset(zone, t),
              `${zone} at ${new Date(t).toISOString()}`,
            )
          }
        },
      ),
      { numRuns: 120 },
    )
  })
})

/** CR and CRLF in TEXT become LF (RFC 5545 §3.3.11 has only \\n). */
const norm = (s: string | undefined) => s?.replace(/\r\n?/g, '\n')

function normalText<T>(v: T): T {
  if (typeof v === 'string') return norm(v) as T
  if (Array.isArray(v)) return v.map(normalText) as T
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalText(x)])) as T
  return v
}
const normText = normalText

/** Participant and alert ids are UUIDv5 of the address or kept through UID; compare by value. */
function normalIds(ev: Record<string, unknown>): Record<string, unknown> {
  const byValue = (o: unknown) =>
    Object.fromEntries(
      Object.values((o ?? {}) as Record<string, Record<string, unknown>>).map((v) => [
        String(v.calendarAddress ?? JSON.stringify(v.trigger)),
        v,
      ]),
    )
  return { ...ev, participants: byValue(ev.participants), alerts: byValue(ev.alerts) }
}

/** A minimal VTIMEZONE reader: the observance with the latest onset at or before `t` (yearly BYMONTH/BYDAY rules). */
function offsetFromVtimezone(vtz: JCalComponent, t: number): number {
  const parseOffset = (s: string) =>
    (s.startsWith('-') ? -1 : 1) * (Number(s.slice(1, 3)) * 3600_000 + Number(s.slice(4, 6)) * 60_000)
  let best: { at: number; to: number } | null = null
  for (const obs of vtz[2]) {
    const get = (n: string) => obs[1].find((p) => p[0] === n)?.[3]
    const from = parseOffset(String(get('tzoffsetfrom')))
    const to = parseOffset(String(get('tzoffsetto')))
    const start = String(get('dtstart'))
    const onsets: number[] = [Date.parse(`${start}Z`) - from]
    const rule = get('rrule') as { bymonth: number; byday: string } | undefined
    if (rule) {
      const nth = Number(rule.byday.slice(0, -2))
      const dow = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'].indexOf(rule.byday.slice(-2))
      for (let y = Number(start.slice(0, 4)) + 1; y <= new Date(t).getUTCFullYear() + 1; y++) {
        const days = new Date(Date.UTC(y, rule.bymonth, 0)).getUTCDate()
        const matches = Array.from({ length: days }, (_, i) => i + 1).filter(
          (d) => new Date(Date.UTC(y, rule.bymonth - 1, d)).getUTCDay() === dow,
        )
        const day = nth > 0 ? matches[nth - 1] : matches[matches.length + nth]
        onsets.push(Date.parse(`${y}-${pad(rule.bymonth)}-${pad(day as number)}T${start.slice(11)}Z`) - from)
      }
    }
    for (const at of onsets) if (at <= t && (!best || at > best.at)) best = { at, to }
  }
  return (best as { to: number }).to
}
