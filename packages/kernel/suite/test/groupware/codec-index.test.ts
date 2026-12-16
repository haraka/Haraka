import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type {
  ExpandedInstance,
  JCalComponent,
  JCalProperty,
  JSCalendarEvent,
  RecurrenceExpander,
  TimeZoneSource,
} from '#groupware'
import {
  createGroupwareParser,
  createICalendarCodec,
  GroupwareError,
  groupwareParser,
  icalendarCodec,
  intlTimeZones,
  vcardCodec,
} from '#groupware'
import { enc, ical, vcard, vevent } from './support/codec.ts'

const window = { start: Date.UTC(2024, 0, 1), end: Date.UTC(2026, 0, 1) }
const opts = { window }
const utc = (s: string) => Date.parse(s)
const index = (b: Uint8Array) => icalendarCodec.index(icalendarCodec.parse(b), opts)
const bare = createICalendarCodec({ expander: null })
/** The index without the recurrence expander. */
const bareIndex = (b: Uint8Array) => bare.index(bare.parse(b), opts)

const rejects = (f: () => unknown, code: string, reason?: string) =>
  assert.throws(
    f,
    (e: unknown) => e instanceof GroupwareError && e.code === code && (reason === undefined || e.reason === reason),
  )

/** A real expander for the seam: daily rules in UTC, enough to show how the index uses the recurrence expander. */
const dailyExpander: RecurrenceExpander = {
  *expand(event: JSCalendarEvent, range, o): Iterable<ExpandedInstance> {
    const count = event.recurrenceRule?.count ?? o.limit
    const length = 3600_000
    let t = Date.parse(`${event.start}Z`)
    for (let n = 0; n < count; n++, t += 86400_000) {
      const rid = new Date(t).toISOString().slice(0, 19)
      const patch = event.recurrenceOverrides?.[rid]
      if (patch && 'excluded' in patch) continue
      if (t + length > range.start && t < range.end) yield { recurrenceId: rid, utcStart: t, utcEnd: t + length, event }
      if (t >= range.end) return
    }
  },
}

describe('calendar index (09 §4)', () => {
  it('indexes a single event: times, people, text, status', () => {
    const ix = index(
      vevent(
        'DTSTART;TZID=Europe/Berlin:20240601T100000',
        'DTEND;TZID=Europe/Berlin:20240601T113000',
        'SUMMARY:Team Sync',
        'DESCRIPTION:Agenda',
        'LOCATION:Room 1',
        'CATEGORIES:Work,Plan',
        'ORGANIZER;CN=Ann:mailto:Ann@Example.com',
        'ATTENDEE;CN=Bob:mailto:BOB@example.com',
        'STATUS:TENTATIVE',
        'SEQUENCE:3',
        'BEGIN:VALARM',
        'UID:al1',
        'TRIGGER:-PT15M',
        'ACTION:DISPLAY',
        'DESCRIPTION:x',
        'END:VALARM',
        'BEGIN:VALARM',
        'UID:al2',
        'TRIGGER;RELATED=END:PT0S',
        'ACTION:EMAIL',
        'REPEAT:2',
        'DURATION:PT5M',
        'END:VALARM',
        'BEGIN:VALARM',
        'TRIGGER;VALUE=DATE-TIME:20240601T070000Z',
        'ACTION:AUDIO',
        'END:VALARM',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'END:VALARM',
      ),
    )
    const start = utc('2024-06-01T08:00:00Z')
    const end = utc('2024-06-01T09:30:00Z')
    assert.equal(ix.kind, 'calendar')
    assert.equal(ix.uid, 'u1')
    assert.equal(ix.component, 'VEVENT')
    assert.equal(ix.floating, false)
    assert.equal(ix.start, start)
    assert.equal(ix.end, end)
    assert.equal(ix.recurrence, null)
    assert.deepEqual(ix.instances, [{ start, end, recurrenceId: null, overridden: false, freeBusy: 'BUSY-TENTATIVE' }])
    assert.deepEqual(
      ix.alarms.map((a) => [a.at - start, a.alertId, a.action]),
      [
        [-3600_000, ix.alarms[0]?.alertId, 'audio'],
        [-900_000, 'al1', 'display'],
        [end - start, 'al2', 'email'],
        [end - start + 300_000, 'al2', 'email'],
        [end - start + 600_000, 'al2', 'email'],
      ],
    )
    assert.equal(ix.organizer, 'mailto:ann@example.com')
    assert.deepEqual(ix.attendees, ['mailto:bob@example.com'])
    assert.equal(ix.sequence, 3)
    assert.equal(ix.status, 'TENTATIVE')
    assert.equal(ix.scheduling, true)
    assert.deepEqual(ix.text.split('\n').sort(), [
      'agenda',
      'ann',
      'bob',
      'mailto:ann@example.com',
      'mailto:bob@example.com',
      'plan',
      'room 1',
      'team sync',
      'work',
    ])
  })

  it('follows RFC 4791 §9.9 for missing ends, floating and all-day times', () => {
    const allDay = index(vevent('DTSTART;VALUE=DATE:20240601', 'TRANSP:TRANSPARENT'))
    assert.equal(allDay.floating, true)
    assert.deepEqual([allDay.start, allDay.end], [utc('2024-06-01T00:00:00Z'), utc('2024-06-02T00:00:00Z')])
    assert.equal(allDay.instances[0]?.freeBusy, 'FREE')
    const point = index(vevent('DTSTART:20240601T100000', 'STATUS:CANCELLED'))
    assert.equal(point.floating, true)
    assert.deepEqual([point.start, point.end], [utc('2024-06-01T10:00:00Z'), utc('2024-06-01T10:00:00Z')])
    assert.equal(point.instances[0]?.freeBusy, 'FREE')
    const dur = index(vevent('DTSTART:20240601T100000Z', 'DURATION:PT2H', 'STATUS:WEIRD'))
    assert.equal(dur.end, utc('2024-06-01T12:00:00Z'))
    assert.equal(dur.status, null)
    const unknownZone = index(
      ical(
        'BEGIN:VTIMEZONE',
        'TZID:Custom',
        'END:VTIMEZONE',
        'BEGIN:VEVENT',
        'UID:x',
        'DTSTART;TZID=Custom:20240601T100000',
        'END:VEVENT',
      ),
    )
    assert.equal(unknownZone.floating, true)
    const outside = index(vevent('DTSTART:20200601T100000Z'))
    assert.deepEqual(outside.instances, [])
    assert.equal(outside.start, utc('2020-06-01T10:00:00Z'))
    const backwards = index(vevent('DTSTART:20240601T100000Z', 'DTEND:20240601T090000Z'))
    assert.equal(backwards.end, backwards.start)
  })

  it('indexes VTODO, VJOURNAL and VFREEBUSY times', () => {
    const todo = (...l: string[]) => index(ical('BEGIN:VTODO', 'UID:t', ...l, 'END:VTODO'))
    assert.deepEqual([todo('DTSTART:20240601T100000Z', 'DURATION:PT1H').end], [utc('2024-06-01T11:00:00Z')])
    assert.deepEqual([todo('DTSTART:20240601T100000Z', 'DUE:20240602T100000Z').end], [utc('2024-06-02T10:00:00Z')])
    assert.deepEqual([todo('DTSTART:20240601T100000Z').end], [utc('2024-06-01T10:00:00Z')])
    assert.deepEqual([todo('DUE:20240601T100000Z').start], [utc('2024-06-01T10:00:00Z')])
    const cc = todo('CREATED:20240601T100000Z', 'COMPLETED:20240602T100000Z')
    assert.deepEqual([cc.start, cc.end], [utc('2024-06-01T10:00:00Z'), utc('2024-06-02T10:00:00Z')])
    assert.equal(todo('COMPLETED:20240602T100000Z').start, utc('2024-06-02T10:00:00Z'))
    const created = todo('CREATED:20240601T100000Z')
    assert.deepEqual([created.start, created.end], [utc('2024-06-01T10:00:00Z'), null])
    const none = todo('SUMMARY:x', 'STATUS:NEEDS-ACTION')
    assert.deepEqual([none.start, none.end, none.instances, none.status], [null, null, [], 'NEEDS-ACTION'])
    assert.equal(todo('DTSTART:20240601T100000Z').instances[0]?.freeBusy, 'FREE')
    const alarm = todo(
      'DUE:20240601T100000Z',
      'BEGIN:VALARM',
      'TRIGGER;RELATED=END:-PT1H',
      'ACTION:DISPLAY',
      'END:VALARM',
    )
    assert.equal(alarm.alarms[0]?.at, utc('2024-06-01T09:00:00Z'))
    const journal = index(ical('BEGIN:VJOURNAL', 'UID:j', 'DTSTART;VALUE=DATE:20240601', 'END:VJOURNAL'))
    assert.deepEqual([journal.component, journal.end], ['VJOURNAL', utc('2024-06-02T00:00:00Z')])
    assert.equal(index(ical('BEGIN:VJOURNAL', 'UID:j', 'END:VJOURNAL')).start, null)
    const fb = index(
      ical(
        'BEGIN:VFREEBUSY',
        'UID:f',
        'FREEBUSY:20240601T100000Z/PT1H,20240602T100000Z/20240602T120000Z',
        'END:VFREEBUSY',
      ),
    )
    assert.deepEqual([fb.start, fb.end], [utc('2024-06-01T10:00:00Z'), utc('2024-06-02T12:00:00Z')])
    assert.equal(index(ical('BEGIN:VFREEBUSY', 'UID:f', 'END:VFREEBUSY')).start, null)
  })

  it('summarises recurrence and, without an expander, indexes the first instance, RDATEs and overrides', () => {
    const b = ical(
      'BEGIN:VEVENT',
      'UID:r',
      'DTSTART:20240601T100000Z',
      'DURATION:PT1H',
      'RRULE:FREQ=DAILY;UNTIL=20240610T100000Z',
      'RDATE:20240620T100000Z',
      'RDATE;VALUE=PERIOD:20240621T100000Z/PT3H,20240622T100000Z/20240622T110000Z',
      'EXDATE:20240620T100000Z',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:r',
      'RECURRENCE-ID:20240603T100000Z',
      'DTSTART:20240603T150000Z',
      'DURATION:PT1H',
      'BEGIN:VALARM',
      'TRIGGER:-PT1M',
      'ACTION:DISPLAY',
      'END:VALARM',
      'END:VEVENT',
    )
    const ix = bareIndex(b)
    assert.deepEqual(ix.recurrence, {
      rules: ['FREQ=DAILY;UNTIL=20240610T100000Z'],
      rdates: 3,
      exdates: 1,
      overrides: ['2024-06-03T10:00:00', '2024-06-20T10:00:00', '2024-06-21T10:00:00', '2024-06-22T10:00:00'],
      until: ix.end,
    })
    assert.deepEqual(
      ix.instances.map((i) => [new Date(i.start).toISOString(), i.end - i.start, i.recurrenceId, i.overridden]),
      [
        ['2024-06-01T10:00:00.000Z', 3600_000, '2024-06-01T10:00:00', false],
        ['2024-06-03T15:00:00.000Z', 3600_000, '2024-06-03T10:00:00', true],
        ['2024-06-21T10:00:00.000Z', 3 * 3600_000, '2024-06-21T10:00:00', false],
        ['2024-06-22T10:00:00.000Z', 3600_000, '2024-06-22T10:00:00', false],
      ],
    )
    assert.equal(ix.alarms[0]?.recurrenceId, '2024-06-03T10:00:00')
    assert.ok((ix.end as number) >= utc('2024-06-22T11:00:00Z'))
    const unbounded = bareIndex(vevent('DTSTART:20240601T100000Z', 'RRULE:FREQ=WEEKLY'))
    assert.equal(unbounded.end, null)
    assert.equal(unbounded.recurrence?.until, null)
    const counted = bareIndex(vevent('DTSTART:20240601T100000Z', 'RRULE:FREQ=DAILY;COUNT=3'))
    assert.equal(counted.end, null)
    const allDay = bareIndex(vevent('DTSTART;VALUE=DATE:20240601', 'RRULE:FREQ=DAILY;UNTIL=20240605'))
    assert.ok((allDay.end as number) >= utc('2024-06-06T00:00:00Z'))
    const lone = bareIndex(
      ical('BEGIN:VEVENT', 'UID:o', 'RECURRENCE-ID:20240603T100000Z', 'DTSTART:20240603T150000Z', 'END:VEVENT'),
    )
    assert.deepEqual(
      lone.instances.map((i) => i.recurrenceId),
      ['2024-06-03T10:00:00'],
    )
    assert.ok(lone.recurrence)
  })

  it('uses the expander seam for every instance in the window and for COUNT ends', () => {
    const codec = createICalendarCodec({ expander: dailyExpander })
    const b = ical(
      'BEGIN:VEVENT',
      'UID:r',
      'DTSTART:20240601T100000Z',
      'DURATION:PT1H',
      'RRULE:FREQ=DAILY;COUNT=4',
      'EXDATE:20240602T100000Z',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:r',
      'RECURRENCE-ID:20240603T100000Z',
      'DTSTART:20240603T100000Z',
      'SUMMARY:changed',
      'END:VEVENT',
    )
    const ix = codec.index(codec.parse(b), opts)
    assert.deepEqual(
      ix.instances.map((i) => [i.recurrenceId, i.overridden]),
      [
        ['2024-06-01T10:00:00', false],
        ['2024-06-03T10:00:00', true],
        ['2024-06-04T10:00:00', false],
      ],
    )
    assert.equal(ix.end, utc('2024-06-04T11:00:00Z'))
    const events = codec.toJSCalendar(codec.parse(b)).events
    const back = codec.fromJSCalendar(events)
    assert.deepEqual(back[2].filter((c) => c[0] === 'vevent').length, 2)
    const added = { ...(events[0] as JSCalendarEvent), recurrenceOverrides: { '2024-07-01T10:00:00': {} } }
    const withRdate = codec.fromJSCalendar([added])
    assert.ok(withRdate[2].some((c) => c[1].some((p) => p[0] === 'rdate')))
  })
})

describe('GroupwareParser (RFC 4791 §4.1, RFC 6352 §5.1)', () => {
  it('parses a calendar object: tree, JSCalendar view and index', () => {
    const p = groupwareParser.parseObject('calendar', vevent('DTSTART:20240601T100000Z', 'SUMMARY:x'), 'a.ics', opts)
    assert.equal(p.kind, 'calendar')
    assert.equal(p.events[0]?.title, 'x')
    assert.equal(p.index.uid, 'u1')
    const todo = groupwareParser.parseObject('calendar', ical('BEGIN:VTODO', 'UID:t', 'END:VTODO'), 't.ics', opts)
    assert.deepEqual(todo.events, [])
  })

  it('parses a contact: tree, JSContact and index', () => {
    const p = groupwareParser.parseObject(
      'addressbook',
      vcard('3.0', 'N:Doe;Jane;;;', 'EMAIL:Jane@X.org'),
      'jane.vcf',
      opts,
    )
    assert.equal(p.kind, 'addressbook')
    assert.equal(p.card.emails?.email1?.address, 'Jane@X.org')
    assert.deepEqual(p.index, {
      kind: 'addressbook',
      uid: 'jane.vcf',
      version: '3.0',
      cardKind: 'individual',
      fullName: 'Jane Doe',
      emails: ['jane@x.org'],
      phones: [],
      members: [],
      text: 'doe\njane\njane@x.org',
    })
  })

  it('refuses what RFC 4791 §4.1 refuses', () => {
    const parse = (b: Uint8Array) => groupwareParser.parseObject('calendar', b, 'x.ics', opts)
    rejects(
      () => parse(enc('BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:a\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n')),
      'GW_INVALID_DATA',
      'method',
    )
    rejects(() => parse(ical()), 'GW_INVALID_DATA', 'required')
    rejects(
      () =>
        parse(
          ical('BEGIN:VEVENT', 'UID:a', 'DTSTART:20240101T000000Z', 'END:VEVENT', 'BEGIN:VTODO', 'UID:a', 'END:VTODO'),
        ),
      'GW_INVALID_DATA',
      'mixed-components',
    )
    rejects(() => parse(ical('BEGIN:VAVAILABILITY', 'UID:a', 'END:VAVAILABILITY')), 'GW_UNSUPPORTED')
    rejects(() => parse(ical('BEGIN:VEVENT', 'DTSTART:20240101T000000Z', 'END:VEVENT')), 'GW_INVALID_DATA', 'required')
    rejects(
      () =>
        parse(
          ical(
            'BEGIN:VEVENT',
            'UID:a',
            'DTSTART:20240101T000000Z',
            'END:VEVENT',
            'BEGIN:VEVENT',
            'UID:b',
            'DTSTART:20240101T000000Z',
            'END:VEVENT',
          ),
        ),
      'GW_INVALID_DATA',
      'uid',
    )
    rejects(
      () =>
        parse(
          ical(
            'BEGIN:VEVENT',
            'UID:a',
            'DTSTART:20240101T000000Z',
            'END:VEVENT',
            'BEGIN:VEVENT',
            'UID:a',
            'DTSTART:20240101T000000Z',
            'END:VEVENT',
          ),
        ),
      'GW_INVALID_DATA',
      'recurrence',
    )
    rejects(() => parse(vevent('SUMMARY:no start')), 'GW_INVALID_DATA', 'required')
    rejects(
      () => parse(vevent('DTSTART:20240101T000000Z', 'DTEND:20240101T010000Z', 'DURATION:PT1H')),
      'GW_INVALID_DATA',
      'date',
    )
    rejects(
      () => parse(ical('BEGIN:VTODO', 'UID:t', 'DUE:20240101T000000Z', 'DURATION:PT1H', 'END:VTODO')),
      'GW_INVALID_DATA',
      'date',
    )
    rejects(() => parse(vevent('DTSTART;TZID=Mars/Olympus:20240101T000000')), 'GW_INVALID_DATA', 'timezone')
    rejects(
      () =>
        parse(
          vevent(
            'DTSTART:20240101T000000Z',
            'BEGIN:VALARM',
            'TRIGGER;VALUE=DATE-TIME;TZID=Mars/Olympus:20240101T000000',
            'END:VALARM',
          ),
        ),
      'GW_INVALID_DATA',
      'timezone',
    )
    assert.ok(
      parse(
        ical(
          'BEGIN:VTIMEZONE',
          'TZID:Mars/Olympus',
          'END:VTIMEZONE',
          'BEGIN:VEVENT',
          'UID:a',
          'DTSTART;TZID=Mars/Olympus:20240101T000000',
          'END:VEVENT',
        ),
      ),
    )
    assert.ok(parse(vevent('DTSTART;TZID=/mozilla.org/20050126_1/America/New_York:20240101T000000')))
    assert.ok(parse(vevent('DTSTART;TZID=W. Europe Standard Time:20240101T000000')))
  })

  it('refuses a second UID in one component or card (RFC 5545 §3.6.1, RFC 6350 §6.7.6 cardinality *1)', () => {
    rejects(
      () => groupwareParser.parseObject('calendar', vevent('UID:u1', 'DTSTART:20240101T000000Z'), 'x.ics', opts),
      'GW_INVALID_DATA',
      'uid',
    )
    rejects(
      () => groupwareParser.parseObject('addressbook', vcard('4.0', 'UID:a', 'UID:a', 'FN:x'), 'x.vcf', opts),
      'GW_INVALID_DATA',
      'uid',
    )
  })

  it('parses iTIP messages, which need METHOD and may omit DTSTART (RFC 5546)', () => {
    const reply = enc(
      'BEGIN:VCALENDAR\r\nMETHOD:REPLY\r\nBEGIN:VEVENT\r\nUID:a\r\nATTENDEE;PARTSTAT=ACCEPTED:mailto:b@x\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n',
    )
    const p = groupwareParser.parseItip(reply, opts)
    assert.equal(p.method, 'REPLY')
    assert.equal(p.events[0]?.method, 'reply')
    assert.equal(p.index.start, null)
    rejects(() => groupwareParser.parseItip(vevent('DTSTART:20240101T000000Z'), opts), 'GW_INVALID_DATA', 'method')
    rejects(
      () =>
        groupwareParser.parseItip(
          enc('BEGIN:VCALENDAR\r\nMETHOD:POLL\r\nBEGIN:VEVENT\r\nUID:a\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n'),
          opts,
        ),
      'GW_UNSUPPORTED',
    )
    assert.equal(createGroupwareParser({ expander: dailyExpander }).parseItip(reply, opts).method, 'REPLY')
  })

  it('vcardCodec writes either version on request', () => {
    const doc = vcardCodec.parse(vcard('4.0', 'FN:A'))
    assert.match(new TextDecoder().decode(vcardCodec.serialize(doc, '3.0')), /VERSION:3\.0/)
    assert.match(new TextDecoder().decode(vcardCodec.serialize(doc)), /VERSION:4\.0/)
    const back = vcardCodec.fromJSContact(vcardCodec.toJSContact(doc), '3.0')
    assert.equal(back.version, '3.0')
  })

  it('indexes cards: names from N, ORG or EMAIL, groups and Apple members', () => {
    const ix = (v: '3.0' | '4.0', ...l: string[]) => vcardCodec.index(vcardCodec.parse(vcard(v, ...l)), 'n.vcf')
    assert.equal(ix('4.0', 'ORG:Acme;Sales').fullName, 'Acme')
    assert.equal(ix('4.0', 'EMAIL:A@B.c').fullName, 'a@b.c')
    assert.equal(ix('4.0', 'NOTE:x').fullName, '')
    assert.equal(ix('4.0', 'N:Doe;Jane;Q,R;Dr.;').fullName, 'Dr. Jane Q R Doe')
    const group = ix(
      '4.0',
      'UID:g',
      'KIND:Group',
      'MEMBER:urn:uuid:1',
      'X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:2',
      'TEL:+1',
    )
    assert.deepEqual(
      [group.uid, group.cardKind, group.members, group.phones],
      ['g', 'group', ['urn:uuid:1', 'urn:uuid:2'], ['+1']],
    )
    assert.equal(ix('4.0', 'X-ADDRESSBOOKSERVER-KIND:group').cardKind, 'group')
  })
})

describe('calendar index edge cases', () => {
  it('indexes an empty calendar, odd alarms, RDATE periods with zones, VTODO rules, floating UNTIL', () => {
    const empty = bareIndex(ical())
    assert.deepEqual(
      [empty.uid, empty.component, empty.start, empty.end, empty.organizer, empty.sequence, empty.status],
      ['', 'VEVENT', null, null, null, 0, null],
    )
    const ev = bareIndex(
      vevent(
        'DTSTART;TZID=Europe/Berlin:20240601T100000',
        'DURATION:PT1H',
        'RRULE:FREQ=DAILY;UNTIL=20240605T100000',
        'RDATE;TZID=Europe/Berlin;VALUE=PERIOD:20240610T100000/20240610T130000',
        'BEGIN:VALARM',
        'TRIGGER;VALUE=DATE:20240601',
        'ACTION:DISPLAY',
        'END:VALARM',
        'BEGIN:VALARM',
        'TRIGGER:-PT5M',
        'END:VALARM',
        'BEGIN:VLOCATION',
        'NAME:x',
        'END:VLOCATION',
      ),
    )
    assert.deepEqual(
      ev.alarms.map((a) => a.action),
      ['display', 'display'],
    )
    const rdate = ev.instances.find((i) => i.recurrenceId === '2024-06-10T10:00:00')
    assert.equal(rdate ? rdate.end - rdate.start : null, 3 * 3600_000)
    const todo = bareIndex(
      ical('BEGIN:VTODO', 'UID:t', 'DTSTART:20240601T100000Z', 'RRULE:FREQ=WEEKLY;COUNT=2', 'END:VTODO'),
    )
    assert.equal(todo.component, 'VTODO')
    assert.equal(todo.instances.length, 1)
    const plain = bareIndex(
      ical(
        'BEGIN:VEVENT',
        'UID:p',
        'DTSTART:20240601T100000Z',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'UID:p',
        'RECURRENCE-ID:20240602T100000Z',
        'DTSTART:20240602T120000Z',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'UID:p',
        'RECURRENCE-ID:20240603T100000Z',
        'END:VEVENT',
      ),
    )
    assert.deepEqual(
      plain.instances.map((i) => [i.recurrenceId, i.overridden]),
      [
        [null, false],
        ['2024-06-02T10:00:00', true],
      ],
    )
    const notimes = bareIndex(
      ical(
        'BEGIN:VEVENT',
        'UID:q',
        'DTSTART:20240601T100000Z',
        'RRULE:FREQ=DAILY;COUNT=2',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'UID:q',
        'RECURRENCE-ID:20240602T100000Z',
        'END:VEVENT',
      ),
    )
    assert.equal(notimes.instances.length, 1)
  })

  it('maps expander instances without a recurrence id and with excluded or empty patches', () => {
    const everything: RecurrenceExpander = {
      *expand(event: JSCalendarEvent): Iterable<ExpandedInstance> {
        const t = Date.parse(`${event.start}Z`)
        yield { recurrenceId: null, utcStart: t, utcEnd: t + 1, event }
        for (const rid of Object.keys(event.recurrenceOverrides ?? {})) {
          const u = Date.parse(`${rid}Z`)
          yield { recurrenceId: rid, utcStart: u, utcEnd: u + 1, event }
        }
      },
    }
    const codec = createICalendarCodec({ expander: everything })
    const b = ical(
      'BEGIN:VEVENT',
      'UID:r',
      'DTSTART:20240601T100000Z',
      'RRULE:FREQ=DAILY',
      'EXDATE:20240602T100000Z',
      'RDATE:20240605T100000Z',
      'END:VEVENT',
    )
    const ix = codec.index(codec.parse(b), opts)
    assert.deepEqual(
      ix.instances.map((i) => [i.recurrenceId, i.overridden]),
      [
        [null, false],
        ['2024-06-02T10:00:00', false],
        ['2024-06-05T10:00:00', false],
      ],
    )
    assert.equal(codec.fromJSCalendar(codec.toJSCalendar(codec.parse(b)).events)[0], 'vcalendar')
  })

  it('finds the override of each instance without converting every override per instance', () => {
    let calls = 0
    const counting: TimeZoneSource = {
      offset: (zone, t) => {
        calls++
        return intlTimeZones.offset(zone, t)
      },
      toUtc: (zone, local) => {
        calls++
        return intlTimeZones.toUtc(zone, local)
      },
    }
    const overrides = (n: number) =>
      Array.from({ length: n }, (_, i) => {
        const rid = `202401${String(i + 2).padStart(2, '0')}T090000Z`
        return ['BEGIN:VEVENT', 'UID:o', `RECURRENCE-ID:${rid}`, `DTSTART:${rid}`, 'END:VEVENT']
      }).flat()
    const work = (n: number) => {
      calls = 0
      const b = ical(
        'BEGIN:VEVENT',
        'UID:o',
        'DTSTART;TZID=Europe/Berlin:20240101T100000',
        'RRULE:FREQ=DAILY',
        'END:VEVENT',
        ...overrides(n),
      )
      const ix = icalendarCodec.index(icalendarCodec.parse(b), { window, timeZones: counting })
      assert.equal(ix.instances.filter((i) => i.overridden).length, n)
      return calls
    }
    const none = work(0)
    assert.ok(work(25) - none < 25 * 20, 'zone lookups grow with the overrides, not overrides times instances')
  })

  it('parses an object with one JSCalendar conversion, as the index alone does', () => {
    let calls = 0
    const counting: TimeZoneSource = {
      offset: (zone, t) => {
        calls++
        return intlTimeZones.offset(zone, t)
      },
      toUtc: (zone, local) => {
        calls++
        return intlTimeZones.toUtc(zone, local)
      },
    }
    const o = { window, timeZones: counting }
    const lookups = (parse: () => unknown) => {
      calls = 0
      parse()
      return calls
    }
    const times = ['DTSTART;TZID=Europe/Berlin:20240601T100000', 'DTEND;TZID=America/New_York:20240601T120000']
    const b = vevent(...times)
    const itip = ical('METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:u1', 'DTSTAMP:20240101T000000Z', ...times, 'END:VEVENT')
    const index = lookups(() => icalendarCodec.index(icalendarCodec.parse(b), o))
    assert.equal(
      lookups(() => groupwareParser.parseObject('calendar', b, 'a.ics', o)),
      index,
    )
    assert.equal(
      lookups(() => groupwareParser.parseItip(itip, o)),
      index,
    )
  })

  it('indexes an absolute trigger once per component, a relative one per instance', () => {
    const ix = index(
      vevent(
        'DTSTART:20240601T100000Z',
        'RRULE:FREQ=DAILY;COUNT=5',
        'BEGIN:VALARM',
        'UID:abs',
        'ACTION:DISPLAY',
        'DESCRIPTION:x',
        'TRIGGER;VALUE=DATE-TIME:20240601T080000Z',
        'END:VALARM',
        'BEGIN:VALARM',
        'UID:rel',
        'ACTION:DISPLAY',
        'DESCRIPTION:x',
        'TRIGGER:-PT15M',
        'END:VALARM',
      ),
    )
    assert.deepEqual(
      ix.alarms.filter((a) => a.alertId === 'abs').map((a) => a.at),
      [utc('2024-06-01T08:00:00Z')],
    )
    assert.equal(ix.alarms.filter((a) => a.alertId === 'rel').length, 5)
  })

  it('counts every VALARM of every instance against the trigger limit, unless it cannot reach the window', () => {
    const alarms = (n: number, trigger: (i: number) => string) =>
      Array.from({ length: n }, (_, i) => [
        'BEGIN:VALARM',
        `UID:a${i}`,
        'ACTION:DISPLAY',
        'DESCRIPTION:x',
        `TRIGGER:${trigger(i)}`,
        'END:VALARM',
      ]).flat()
    const daily = (...lines: string[]) => vevent('DTSTART:20240101T100000Z', 'RRULE:FREQ=DAILY;COUNT=731', ...lines)
    // each reaches the window from the last few instances only: 140 × 731 looks at more than 100 000
    rejects(() => index(daily(...alarms(140, (i) => `-P${700 + (i % 31)}D`))), 'GW_LIMIT')
    // none can reach the window from any instance: looked at once per component, not per instance
    assert.equal(index(daily(...alarms(200, () => '-P3000D'))).alarms.length, 0)
  })

  it('reads the properties of a series a fixed number of times, whatever its instance count', () => {
    const scans = (count: number) => {
      const parsed = icalendarCodec.parse(
        vevent('DTSTART:20240101T100000Z', 'TRANSP:OPAQUE', `RRULE:FREQ=DAILY;COUNT=${count}`),
      )
      const master = parsed[2][0] as [string, JCalProperty[], JCalComponent[]]
      let n = 0
      master[1] = new Proxy(master[1], {
        get(target, key, receiver) {
          if (key === 'find' || key === 'filter' || key === 'some' || key === Symbol.iterator) n++
          return Reflect.get(target, key, receiver)
        },
      })
      assert.equal(icalendarCodec.index(parsed, opts).instances.length, count)
      return n
    }
    assert.equal(scans(200), scans(10))
  })

  it('refuses an object whose alarm repeats over its instances pass the trigger limit', () => {
    const alarm = ['BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:x', 'TRIGGER:-PT1M', 'REPEAT:1000', 'DURATION:PT1S']
    const b = vevent('DTSTART:20240101T000000Z', 'RRULE:FREQ=HOURLY;COUNT=200', ...alarm, 'END:VALARM')
    rejects(() => index(b), 'GW_LIMIT')
    rejects(() => groupwareParser.parseObject('calendar', b, 'a.ics', opts), 'GW_LIMIT')
  })
})

describe('codec odds and ends', () => {
  it('covers the remaining value and index shapes', () => {
    assert.deepEqual(icalendarCodec.parse(vevent('X-P;VALUE=PERIOD:bad/PT1H'))[2][0]?.[1].at(-1), [
      'x-p',
      {},
      'unknown',
      'bad/PT1H',
    ])
    assert.deepEqual(vcardCodec.parse(vcard('4.0', 'X-T;VALUE=time:1022')).card[1][1], ['x-t', {}, 'time', '10:22'])
    const todo = bareIndex(
      ical('BEGIN:VTODO', 'UID:t', 'DUE:20240601T100000Z', 'RRULE:FREQ=DAILY;COUNT=2', 'END:VTODO'),
    )
    assert.equal(todo.instances[0]?.recurrenceId, null)
    assert.equal(index(ical('BEGIN:VEVENT', 'DTSTART:20240601T100000Z', 'END:VEVENT')).uid, '')
    assert.equal(vcardCodec.index(vcardCodec.parse(vcard('4.0', 'N:Doe;Jane')), 'x').fullName, 'Jane Doe')
    assert.equal(icalendarCodec.fromJSCalendar([])[0], 'vcalendar')
    rejects(
      () =>
        groupwareParser.parseObject(
          'calendar',
          ical(
            'BEGIN:VEVENT',
            'UID:a',
            'RECURRENCE-ID:20240101T000000Z',
            'DTSTART:20240101T000000Z',
            'END:VEVENT',
            'BEGIN:VEVENT',
            'UID:a',
            'RECURRENCE-ID:20240101T000000Z',
            'DTSTART:20240101T000000Z',
            'END:VEVENT',
          ),
          'x.ics',
          opts,
        ),
      'GW_INVALID_DATA',
      'recurrence',
    )
  })
})
