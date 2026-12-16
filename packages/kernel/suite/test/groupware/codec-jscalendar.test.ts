import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { JCal, JCalComponent, JCalProperty, JSCalendarEvent, Participant, TimeZoneSource } from '#groupware'
import {
  createICalendarCodec,
  fromJSCalendar,
  GroupwareError,
  icalendarCodec,
  parseICalendar,
  serializeICalendar,
  toJSCalendar,
  vtimezoneZone,
} from '#groupware'
import { applyPatch } from '../../src/groupware/codec/patch.ts'
import { durationParts, formatDuration } from '../../src/groupware/codec/time.ts'
import { ianaZoneFor, intlTimeZones, localMs } from '../../src/groupware/codec/timezones.ts'
import { contains, dec, deepEqual, ical, vevent } from './support/codec.ts'
import { assertLinear } from './support/linear.ts'

const convert = (b: Uint8Array) => toJSCalendar(parseICalendar(b)).events
const back = (events: readonly JSCalendarEvent[], opts = {}) => fromJSCalendar(events, opts)
const text = (j: JCal) => dec(serializeICalendar(j)).replaceAll('\r\n ', '')
const roundTrip = (events: readonly JSCalendarEvent[]) =>
  toJSCalendar(parseICalendar(serializeICalendar(back(events)))).events
/** A VALARM without UID gains one on the way back; compare alerts without it. */
const withoutAlarmUids = (e: unknown): unknown =>
  JSON.parse(JSON.stringify(e), (_k, v) =>
    Array.isArray(v) ? v.filter((p) => !(Array.isArray(p) && p[0] === 'uid')) : v,
  )
/** JSCalendar → iCalendar → JSCalendar keeps the first conversion, and a second round changes nothing. */
const stable = (events: readonly JSCalendarEvent[]) => {
  const again = roundTrip(events)
  for (const [i, e] of events.entries())
    assert.equal(contains(withoutAlarmUids(e), withoutAlarmUids(again[i])), null, JSON.stringify(again[i]))
  assert.deepEqual(roundTrip(again), again)
}

describe('iCalendar → JSCalendar → iCalendar, property by property', () => {
  it('converts participants: every ATTENDEE parameter, SENT-BY, unknown values', () => {
    const [ev] = convert(
      vevent(
        'DTSTART:20240601T100000Z',
        'ORGANIZER;SENT-BY="mailto:sekret%C3%A4r@example.com";EMAIL=org@example.com:mailto:org@example.com',
        'ATTENDEE;CUTYPE=ROOM;PARTSTAT=X-MAYBE;ROLE=X-HELPER;RSVP=FALSE;DELEGATED-TO="mailto:d@x","mailto:e@x";DELEGATED-FROM="mailto:f@x";MEMBER="mailto:g@x";CN=A,B;SENT-BY="http://not-mail";X-NUM-GUESTS=2:mailto:a@x',
        'ATTENDEE;CUTYPE=UNKNOWN;SENT-BY="mailto:%zz@x":mailto:b@x',
        'ATTENDEE;CUTYPE=X-ROBOT;OWNER=FALSE:mailto:c@x',
      ),
    )
    assert.ok(ev)
    assert.equal(ev.sentBy, 'sekretär@example.com')
    const ps = Object.values(ev.participants ?? {})
    const by = (a: string) => ps.find((p) => p.calendarAddress === a)
    assert.deepEqual(by('mailto:org@example.com'), {
      '@type': 'Participant',
      calendarAddress: 'mailto:org@example.com',
      isOwner: true,
      email: 'org@example.com',
      sentBy: 'sekretär@example.com',
    })
    assert.deepEqual(by('mailto:a@x'), {
      '@type': 'Participant',
      calendarAddress: 'mailto:a@x',
      name: 'A,B',
      kind: 'location',
      participationStatus: 'x-maybe',
      role: 'x-helper',
      expectReply: false,
      delegatedTo: { 'mailto:d@x': true, 'mailto:e@x': true },
      delegatedFrom: { 'mailto:f@x': true },
      memberOf: { 'mailto:g@x': true },
    })
    assert.equal(by('mailto:b@x')?.kind, undefined)
    assert.equal(by('mailto:c@x')?.kind, 'x-robot')
    assert.equal(by('mailto:c@x')?.isOwner, false)
    const kept = Object.values(ev.iCalendar?.convertedProperties ?? {}).map((c) => c.parameters)
    assert.ok(kept.some((p) => p?.['x-num-guests'] === '2' && p['sent-by'] === 'http://not-mail'))
    const out = text(back([ev]))
    assert.match(out, /ORGANIZER;EMAIL=org@example\.com;SENT-BY="mailto:sekretär@example\.com":mailto:org@example\.com/)
    assert.match(
      out,
      /CUTYPE=ROOM;PARTSTAT=X-MAYBE;ROLE=X-HELPER;RSVP=FALSE;DELEGATED-TO="mailto:d@x","mailto:e@x";DELEGATED-FROM="mailto:f@x";MEMBER="mailto:g@x"/,
    )
    assert.match(out, /X-NUM-GUESTS=2/)
    stable([ev])
  })

  it('converts recurrence rules part by part and keeps a rule it cannot', () => {
    const [ev] = convert(
      vevent(
        'DTSTART;TZID=America/New_York:20240601T100000',
        'RRULE:FREQ=MONTHLY;INTERVAL=2;COUNT=10;BYDAY=1MO,-1FR,TU;BYMONTHDAY=1,-1;BYYEARDAY=100;BYWEEKNO=20;BYMONTH=3L,4;BYHOUR=9;BYMINUTE=30;BYSECOND=0;BYSETPOS=1;WKST=SU;RSCALE=GREGORIAN;SKIP=FORWARD',
        'RRULE:FREQ=DAILY',
      ),
    )
    assert.deepEqual(ev?.recurrenceRule, {
      '@type': 'RecurrenceRule',
      frequency: 'monthly',
      interval: 2,
      count: 10,
      byDay: [
        { '@type': 'NDay', day: 'mo', nthOfPeriod: 1 },
        { '@type': 'NDay', day: 'fr', nthOfPeriod: -1 },
        { '@type': 'NDay', day: 'tu' },
      ],
      byMonthDay: [1, -1],
      byYearDay: [100],
      byWeekNo: [20],
      byMonth: ['3L', '4'],
      byHour: [9],
      byMinute: [30],
      bySecond: [0],
      bySetPosition: [1],
      firstDayOfWeek: 'su',
      rscale: 'gregorian',
      skip: 'forward',
    })
    assert.deepEqual(ev?.iCalendar?.properties, [['rrule', {}, 'recur', { freq: 'DAILY' }]])
    stable([ev as JSCalendarEvent])
    const [x] = convert(vevent('DTSTART:20240601T100000Z', 'RRULE:FREQ=DAILY;X-NAME=1'))
    assert.equal(x?.recurrenceRule, undefined)
    assert.deepEqual(x?.iCalendar?.properties, [['rrule', {}, 'recur', { freq: 'DAILY', 'x-name': '1' }]])
  })

  it('writes UNTIL in the form of DTSTART (§3.2 remarks)', () => {
    const until = (start: string) => {
      const [ev] = convert(vevent(start, 'RRULE:FREQ=DAILY;UNTIL=20240610T100000Z'))
      return text(back([ev as JSCalendarEvent])).match(/BEGIN:VEVENT[\s\S]*?(RRULE:[^\r]*)/)?.[1]
    }
    assert.equal(until('DTSTART;TZID=Europe/Berlin:20240601T120000'), 'RRULE:FREQ=DAILY;UNTIL=20240610T100000Z')
    assert.equal(until('DTSTART:20240601T100000Z'), 'RRULE:FREQ=DAILY;UNTIL=20240610T100000Z')
    assert.equal(until('DTSTART:20240601T100000'), 'RRULE:FREQ=DAILY;UNTIL=20240610T100000')
    const [d] = convert(
      vevent('DTSTART;VALUE=DATE:20240601', 'RRULE:FREQ=DAILY;UNTIL=20240610', 'EXDATE;VALUE=DATE:20240602'),
    )
    assert.equal(d?.recurrenceRule?.until, '2024-06-10T00:00:00')
    const out = text(back([d as JSCalendarEvent]))
    assert.match(out, /RRULE:FREQ=DAILY;UNTIL=20240610\r\n/)
    assert.match(out, /EXDATE;VALUE=DATE:20240602\r\n/)
  })

  it('converts DTEND across zones, by DATE days, and keeps DURATION as written', () => {
    const [a] = convert(vevent('DTSTART;TZID=Europe/Berlin:20241017T130000', 'DTEND;TZID=Asia/Bangkok:20241018T040000'))
    assert.deepEqual([a?.duration, a?.endTimeZone], ['PT10H', 'Asia/Bangkok'])
    assert.match(text(back([a as JSCalendarEvent])), /DTEND;TZID=Asia\/Bangkok:20241018T040000/)
    const [b] = convert(vevent('DTSTART;VALUE=DATE:20240102', 'DTEND;VALUE=DATE:20240107'))
    assert.equal(b?.duration, 'P5D')
    assert.match(text(back([b as JSCalendarEvent])), /DTEND;VALUE=DATE:20240107/)
    const [c] = convert(vevent('DTSTART;VALUE=DATE:20240102', 'DURATION:P2D'))
    assert.match(text(back([c as JSCalendarEvent])), /DURATION:P2D/)
    const [d] = convert(vevent('DTSTART:20240102T100000Z', 'DTEND:20240102T110000Z'))
    assert.match(text(back([d as JSCalendarEvent])), /DTEND:20240102T110000Z/)
    const [e] = convert(vevent('DTSTART:20240102T100000', 'DTEND:20240102T113000'))
    assert.match(text(back([e as JSCalendarEvent])), /DTEND:20240102T113000/)
    const [f] = convert(vevent('DTEND:20240102T113000Z'))
    assert.deepEqual(f?.iCalendar?.properties, [['dtend', {}, 'date-time', '2024-01-02T11:30:00Z']])
  })

  it('converts descriptions, titles and the simple properties', () => {
    const [ev] = convert(
      vevent(
        'DTSTART:20240601T100000Z',
        'SUMMARY;LANGUAGE=de:Hallo',
        'DESCRIPTION;DERIVED=TRUE:plain',
        'STYLED-DESCRIPTION;FMTTYPE=text/html:<b>rich</b>',
        'STYLED-DESCRIPTION;FMTTYPE=application/pdf;VALUE=URI:http://x/d.pdf',
        'CLASS:CONFIDENTIAL',
        'COLOR:turquoise',
        'PRIORITY:5',
        'SEQUENCE:2',
        'STATUS:CANCELLED',
        'TRANSP:TRANSPARENT',
        'CREATED:20240101T000000Z',
        'LAST-MODIFIED:20240102T000000Z',
        'CONCEPT:http://example.com/c1',
        'CATEGORIES;LANGUAGE=en:a',
        'SHOW-WITHOUT-TIME;VALUE=BOOLEAN:TRUE',
        'RELATED-TO;RELTYPE=PARENT:p1',
        'RELATED-TO:p2',
        'JSID:ignored',
        'JSPROP;JSPTR="example.com:x":{"a":1}',
        'JSPROP;JSPTR="title":"not applied"',
        'JSPROP;JSPTR="missing/child":1',
        'JSPROP:no pointer',
        'JSPROP;JSPTR="bad":{',
      ),
    )
    assert.ok(ev)
    assert.deepEqual(
      [
        ev.title,
        ev.locale,
        ev.description,
        ev.descriptionContentType,
        ev.privacy,
        ev.color,
        ev.priority,
        ev.sequence,
        ev.status,
        ev.freeBusyStatus,
        ev.created,
        ev.updated,
        ev.showWithoutTime,
      ],
      [
        'Hallo',
        'de',
        '<b>rich</b>',
        'text/html',
        'secret',
        'turquoise',
        5,
        2,
        'cancelled',
        'free',
        '2024-01-01T00:00:00Z',
        '2024-01-01T00:00:00Z',
        true,
      ],
    )
    assert.deepEqual(ev.categories, { 'http://example.com/c1': true })
    assert.deepEqual(ev.relatedTo, {
      p1: { '@type': 'Relation', relation: { parent: true } },
      p2: { '@type': 'Relation', relation: {} },
    })
    assert.deepEqual(ev['example.com:x'], { a: 1 })
    assert.equal((ev as unknown as Record<string, unknown>).missing, undefined)
    const kept = (ev.iCalendar?.properties ?? []).map((p) => p[0])
    assert.deepEqual(kept.sort(), ['categories', 'description', 'jsprop', 'jsprop', 'styled-description'])
    const out = text(back([ev]))
    for (const l of [
      'STYLED-DESCRIPTION;FMTTYPE=text/html:<b>rich</b>',
      'CLASS:CONFIDENTIAL',
      'SHOW-WITHOUT-TIME:TRUE',
      'RELATED-TO;RELTYPE=PARENT:p1',
      'RELATED-TO:p2',
      'CONCEPT:http://example.com/c1',
      'JSPROP;JSPTR=example.com:x:{"a":1}'.replace('JSPTR=example.com:x', 'JSPTR="example.com:x"'),
    ])
      assert.ok(out.includes(l), `${l} in ${out}`)
    stable([ev])
  })

  it('maps an unknown CLASS to private and keeps the original', () => {
    const [ev] = convert(
      vevent('DTSTART:20240601T100000Z', 'CLASS:X-SECRET', 'TRANSP:X-ODD', 'DTSTAMP;X-A=1:20240101T000000'),
    )
    assert.equal(ev?.privacy, 'private')
    assert.deepEqual((ev?.iCalendar?.properties ?? []).map((p) => p[0]).sort(), ['class', 'dtstamp', 'transp'])
    const out = text(back([ev as JSCalendarEvent]))
    assert.match(out, /CLASS:X-SECRET/)
    assert.doesNotMatch(out, /CLASS:PRIVATE/)
  })

  it('keeps LAST-MODIFIED of an iTIP message and reads it without DTSTAMP', () => {
    const itip = parseICalendar(
      ical(
        'METHOD:REQUEST',
        'BEGIN:VEVENT',
        'UID:a',
        'DTSTAMP:20240101T000000Z',
        'LAST-MODIFIED:20240102T000000Z',
        'END:VEVENT',
      ),
    )
    const { method, events } = toJSCalendar(itip)
    assert.equal(method, 'REQUEST')
    assert.deepEqual(events[0]?.iCalendar?.properties, [['last-modified', {}, 'date-time', '2024-01-02T00:00:00Z']])
    assert.match(text(back(events)), /METHOD:REQUEST/)
    const [noStamp] = convert(
      ical(
        'BEGIN:VEVENT',
        'UID:a',
        'LAST-MODIFIED:20240102T000000Z',
        'CREATED:20240101T000000',
        'SEQUENCE;VALUE=TEXT:x',
        'PRIORITY;VALUE=TEXT:y',
        'END:VEVENT',
      ),
    )
    assert.equal(noStamp?.updated, '2024-01-02T00:00:00Z')
    assert.deepEqual(
      (noStamp?.iCalendar?.properties ?? []).map((p) => p[0]),
      ['created', 'sequence', 'priority'],
    )
  })

  it('converts links: ATTACH (URI and BINARY), IMAGE, URL and LINK', () => {
    const [ev] = convert(
      vevent(
        'DTSTART:20240601T100000Z',
        'ATTACH;FMTTYPE=application/pdf;FILENAME=a.pdf;SIZE=1234:https://x/a.pdf',
        'ATTACH;ENCODING=BASE64;VALUE=BINARY;FMTTYPE=text/plain;SIZE=big:AAEC',
        'ATTACH;VALUE=BINARY;ENCODING=BASE64:AAED',
        'IMAGE;VALUE=URI;DISPLAY=BADGE,THUMBNAIL;FMTTYPE=image/png:https://x/i.png',
        'URL:https://x/event',
        'URL:https://x/second',
        'LINK;LINKREL=latest-version;LABEL=Latest;FMTTYPE=text/html;VALUE=URI:https://x/l',
        'LINK;VALUE=URI:https://x/norel',
        'LINK;VALUE=TEXT:not a uri',
      ),
    )
    const links = Object.values(ev?.links ?? {})
    assert.deepEqual(
      links.map((l) => [l.rel, l.href, l.title, l.size, l.contentType]),
      [
        ['enclosure', 'https://x/a.pdf', 'a.pdf', 1234, 'application/pdf'],
        ['enclosure', 'data:text/plain;base64,AAEC', undefined, undefined, 'text/plain'],
        ['enclosure', 'data:;base64,AAED', undefined, undefined, undefined],
        ['icon', 'https://x/i.png', undefined, undefined, 'image/png'],
        ['describedby', 'https://x/event', undefined, undefined, undefined],
        ['describedby', 'https://x/second', undefined, undefined, undefined],
        ['latest-version', 'https://x/l', 'Latest', undefined, 'text/html'],
        [undefined, 'https://x/norel', undefined, undefined, undefined],
      ],
    )
    assert.deepEqual(links[3]?.display, { badge: true, thumbnail: true })
    assert.deepEqual(ev?.iCalendar?.properties, [['link', {}, 'text', 'not a uri']])
    const out = text(back([ev as JSCalendarEvent]))
    for (const l of [
      'ATTACH;FMTTYPE=application/pdf;FILENAME=a.pdf;SIZE=1234:https://x/a.pdf',
      'ATTACH;FMTTYPE=text/plain;ENCODING=BASE64;SIZE=big;VALUE=BINARY:AAEC',
      'IMAGE;FMTTYPE=image/png;DISPLAY=BADGE,THUMBNAIL:https://x/i.png',
      'URL:https://x/event',
      'LINK;LINKREL=describedby:https://x/second',
      'LINK;FMTTYPE=text/html;LABEL=Latest;LINKREL=latest-version:https://x/l',
    ])
      assert.ok(out.includes(l), `${l} in ${out}`)
    stable([ev as JSCalendarEvent])
  })

  it('converts locations: LOCATION with GEO, VLOCATION components, CONFERENCE', () => {
    const [ev] = convert(
      vevent(
        'DTSTART:20240601T100000Z',
        'LOCATION;ALTREP="http://x/room":Room 1',
        'LOCATION:Second room',
        'GEO:52.5;13.4',
        'GEO:1;2',
        'CONFERENCE;VALUE=URI;FEATURE=AUDIO,VIDEO;LABEL=Join:https://meet/x',
        'BEGIN:VLOCATION',
        'UID:vl1',
        'NAME:Hall',
        'LOCATION-TYPE:hall,venue',
        'GEO:1.5;2.5',
        'URL:https://x/hall',
        'LINK;VALUE=TEXT:no',
        'X-V:1',
        'BEGIN:X-SUB',
        'END:X-SUB',
        'END:VLOCATION',
        'BEGIN:VLOCATION',
        'NAME:Annex',
        'COORDINATES;VALUE=URI:geo:1,2;u=5',
        'END:VLOCATION',
      ),
    )
    assert.ok(ev)
    const locs = Object.entries(ev.locations ?? {})
    assert.equal(ev.mainLocationId, locs[0]?.[0])
    assert.deepEqual(
      locs.map(([, l]) => [l.name, l.coordinates]),
      [
        ['Room 1', 'geo:52.5,13.4'],
        ['Hall', 'geo:1.5,2.5'],
        ['Annex', 'geo:1,2;u=5'],
      ],
    )
    assert.deepEqual(locs[1]?.[1].locationTypes, { hall: true, venue: true })
    assert.deepEqual(Object.values(ev.virtualLocations ?? {}), [
      { '@type': 'VirtualLocation', uri: 'https://meet/x', name: 'Join', features: { audio: true, video: true } },
    ])
    const out = text(back([ev]))
    for (const l of [
      'LOCATION;ALTREP="http://x/room":Room 1',
      'GEO:52.5;13.4',
      'LOCATION:Second room',
      'GEO:1;2',
      'CONFERENCE;LABEL=Join;FEATURE=AUDIO,VIDEO:https://meet/x',
      'NAME:Hall',
      'LOCATION-TYPE:hall,venue',
      'GEO:1.5;2.5',
      'COORDINATES:geo:1,2;u=5',
      'BEGIN:X-SUB',
    ])
      assert.ok(out.includes(l), `${l} in ${out}`)
    stable([ev])
  })

  it('converts PARTICIPANT components, merged with an ATTENDEE or alone', () => {
    const [ev] = convert(
      vevent(
        'DTSTART:20240601T100000Z',
        'ATTENDEE;CN=Ann:mailto:a@x',
        'BEGIN:PARTICIPANT',
        'UID:pa',
        'CALENDAR-ADDRESS:mailto:a@x',
        'STYLED-DESCRIPTION;FMTTYPE=text/html:<i>hi</i>',
        'SUMMARY:ignored, CN wins',
        'URL:https://x/ann',
        'LINK;VALUE=TEXT:t',
        'BEGIN:X-SUB',
        'END:X-SUB',
        'END:PARTICIPANT',
        'BEGIN:PARTICIPANT',
        'UID:pb',
        'JSID:bee',
        'SUMMARY:Bee',
        'DESCRIPTION:no address',
        'END:PARTICIPANT',
        'BEGIN:PARTICIPANT',
        'SUMMARY:No id',
        'END:PARTICIPANT',
      ),
    )
    const ps = ev?.participants ?? {}
    const ann = Object.values(ps).find((p) => p.calendarAddress === 'mailto:a@x')
    assert.deepEqual([ann?.name, ann?.description, ann?.descriptionContentType], ['Ann', '<i>hi</i>', 'text/html'])
    assert.ok(ann?.links)
    assert.deepEqual([ps.bee?.name, ps.bee?.description], ['Bee', 'no address'])
    assert.equal(Object.keys(ps).length, 3)
    const out = text(back([ev as JSCalendarEvent]))
    for (const l of [
      'ATTENDEE;CN=Ann:mailto:a@x',
      'CALENDAR-ADDRESS:mailto:a@x',
      'STYLED-DESCRIPTION;FMTTYPE=text/html:<i>hi</i>',
      'JSID:bee',
      'SUMMARY:Bee',
      'SUMMARY:No id',
    ])
      assert.ok(out.includes(l), `${l} in ${out}`)
    stable([ev as JSCalendarEvent])
  })

  it('converts alarms: offsets, absolute triggers, snooze relations, unknown actions', () => {
    const [ev] = convert(
      vevent(
        'DTSTART:20240601T100000Z',
        'BEGIN:VALARM',
        'UID:a1',
        'TRIGGER;RELATED=END:-PT5M',
        'ACTION:EMAIL',
        'ACKNOWLEDGED:20240601T090000Z',
        'ACKNOWLEDGED:20240601T0900',
        'END:VALARM',
        'BEGIN:VALARM',
        'UID:a2',
        'JSID:snooze',
        'TRIGGER;VALUE=DATE-TIME:20240601T095500Z',
        'RELATED-TO;RELTYPE=SNOOZE:a1',
        'RELATED-TO:unknown-uid',
        'ACTION:DISPLAY',
        'JSPROP;JSPTR="example.com:x":true',
        'BEGIN:X-SUB',
        'END:X-SUB',
        'END:VALARM',
        'BEGIN:VALARM',
        'TRIGGER;VALUE=DATE-TIME:20240601T095500',
        'ACTION:X-BEEP',
        'END:VALARM',
      ),
    )
    const alerts = ev?.alerts ?? {}
    assert.deepEqual(alerts.a1?.trigger, { '@type': 'OffsetTrigger', offset: '-PT5M', relativeTo: 'end' })
    assert.equal(alerts.a1?.action, 'email')
    assert.equal(alerts.a1?.acknowledged, '2024-06-01T09:00:00Z')
    assert.deepEqual(alerts.snooze?.relatedTo, {
      a1: { '@type': 'Relation', relation: { snooze: true } },
      'unknown-uid': { '@type': 'Relation', relation: {} },
    })
    assert.equal(alerts.snooze?.['example.com:x'], true)
    const third = Object.entries(alerts).find(([k]) => k !== 'a1' && k !== 'snooze')?.[1]
    assert.deepEqual(third?.trigger, { '@type': 'AbsoluteTrigger', when: '2024-06-01T09:55:00Z' })
    const out = text(back([ev as JSCalendarEvent]))
    for (const l of [
      'TRIGGER;RELATED=END:-PT5M',
      'ACTION:EMAIL',
      'ACKNOWLEDGED:20240601T090000Z',
      'JSID:snooze',
      'TRIGGER;VALUE=DATE-TIME:20240601T095500Z',
      'RELATED-TO;RELTYPE=SNOOZE:a1',
      'ACTION:X-BEEP',
      'JSPROP;JSPTR="example.com:x":true',
    ])
      assert.ok(out.includes(l), `${l} in ${out}`)
    stable([ev as JSCalendarEvent])
  })

  it('turns overrides into patches and back, with RDATE periods and THISANDFUTURE', () => {
    const src = ical(
      'BEGIN:VEVENT',
      'UID:r',
      'DTSTART;TZID=Europe/Berlin:20240101T100000',
      'DURATION:PT1H',
      'RRULE:FREQ=DAILY;COUNT=10',
      'RDATE;TZID=Europe/Berlin;VALUE=PERIOD:20240201T100000/PT3H,20240202T100000/20240202T120000',
      'RDATE:20240203T090000Z',
      'EXDATE:20240103T090000Z',
      'SUMMARY:Daily',
      'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:a@x',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:r',
      'RECURRENCE-ID;TZID=Europe/Berlin;RANGE=THISANDFUTURE:20240105T100000',
      'DTSTART;TZID=Europe/Berlin:20240105T110000',
      'DURATION:PT1H',
      'SUMMARY:Daily',
      'ATTENDEE;PARTSTAT=ACCEPTED:mailto:a@x',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:r',
      'RECURRENCE-ID:20240201T090000Z',
      'DTSTART;TZID=Europe/Berlin:20240201T100000',
      'DURATION:PT1H',
      'SUMMARY:Changed RDATE',
      'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:a@x',
      'END:VEVENT',
    )
    const [ev] = convert(src)
    assert.ok(ev)
    const ov = ev.recurrenceOverrides ?? {}
    assert.deepEqual(ov['2024-01-03T10:00:00'], { excluded: true })
    assert.deepEqual(ov['2024-02-03T10:00:00'], {})
    assert.deepEqual(ov['2024-02-02T10:00:00'], { duration: 'PT2H' })
    assert.deepEqual(ov['2024-02-01T10:00:00'], { duration: 'PT3H', title: 'Changed RDATE' })
    const moved = ov['2024-01-05T10:00:00'] as Record<string, unknown>
    assert.equal(moved.start, '2024-01-05T11:00:00')
    assert.equal(Object.entries(moved).find(([k]) => k.endsWith('participationStatus'))?.[1], 'accepted')
    assert.ok(JSON.stringify(moved).includes('THISANDFUTURE'))
    const out = text(back([ev]))
    for (const l of [
      'RDATE;TZID=Europe/Berlin;VALUE=PERIOD:20240201T100000/PT3H',
      'RDATE;TZID=Europe/Berlin;VALUE=PERIOD:20240202T100000/PT2H',
      'RDATE;TZID=Europe/Berlin:20240203T100000',
      'EXDATE;TZID=Europe/Berlin:20240103T100000',
      'RECURRENCE-ID;TZID=Europe/Berlin;RANGE=THISANDFUTURE:20240105T100000',
      'SUMMARY:Changed RDATE',
    ])
      assert.ok(out.includes(l), `${l} in ${out}`)
    stable([ev])
  })

  it('keeps stand-alone instances, events without a rule and several events', () => {
    const events = convert(
      ical(
        'BEGIN:VEVENT',
        'UID:x',
        'DTSTART:20240101T100000Z',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'UID:x',
        'RECURRENCE-ID:20240102T100000Z',
        'DTSTART:20240102T110000Z',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'DTSTART:20240101T100000Z',
        'END:VEVENT',
      ),
    )
    assert.deepEqual(
      events.map((e) => [e.uid, e.recurrenceId, e.recurrenceIdTimeZone]),
      [
        ['x', undefined, undefined],
        ['x', '2024-01-02T10:00:00', 'Etc/UTC'],
        [undefined, undefined, undefined],
      ],
    )
    assert.match(text(back(events.slice(0, 2))), /RECURRENCE-ID:20240102T100000Z/)
  })

  it('maps TZIDs to IANA names and carries a custom VTIMEZONE', () => {
    const custom = ical(
      'BEGIN:VTIMEZONE',
      'TZID:Custom Zone',
      'BEGIN:STANDARD',
      'DTSTART:19700101T000000',
      'TZOFFSETFROM:+0300',
      'TZOFFSETTO:+0300',
      'END:STANDARD',
      'END:VTIMEZONE',
      'BEGIN:VTIMEZONE',
      'TZID:Europe/Paris',
      'END:VTIMEZONE',
      'BEGIN:VEVENT',
      'UID:c',
      'DTSTART;TZID=Custom Zone:20240101T100000',
      'DTEND;TZID=Custom Zone:20240101T110000',
      'EXDATE:20240102T070000Z',
      'RRULE:FREQ=DAILY;UNTIL=20240110T070000Z',
      'END:VEVENT',
    )
    const [ev] = convert(custom)
    assert.equal(ev?.timeZone, 'Custom Zone')
    assert.equal(ev?.duration, 'PT1H')
    assert.equal(ev?.iCalendar?.components?.[0]?.[0], 'vtimezone')
    const out = back([ev as JSCalendarEvent])
    assert.deepEqual(
      out[2].filter((c) => c[0] === 'vtimezone').map((c) => c[1][0]?.[3]),
      ['Custom Zone'],
    )
    assert.equal(ianaZoneFor('/freeassociation.sourceforge.net/Tzfile/Europe/London'), 'Europe/London')
    assert.equal(ianaZoneFor('Eastern Standard Time'), 'America/New_York')
    assert.equal(ianaZoneFor('Nowhere'), null)
    const Real = Intl.DateTimeFormat
    let built = 0
    Intl.DateTimeFormat = new Proxy(Real, {
      construct(target, args) {
        built++
        return Reflect.construct(target, args)
      },
    })
    try {
      const zone = 'America/Argentina/ComodRivadavia'
      for (let i = 0; i < 64; i++) {
        const spelling = [...zone].map((c, j) => ((i >> (j % 6)) & 1 ? c.toUpperCase() : c.toLowerCase())).join('')
        assert.equal(ianaZoneFor(spelling), spelling)
      }
    } finally {
      Intl.DateTimeFormat = Real
    }
    assert.ok(built <= 1, `every spelling of one zone shares one cached format, built ${built}`)
    // U+212A KELVIN SIGN lower-cases to `k`, but no zone name holds it
    assert.equal(ianaZoneFor('Asia/Kolkata'), 'Asia/Kolkata')
    assert.equal(ianaZoneFor('Asia/\u212Aolkata'), null)
    const kelvin = icalendarCodec.parse(
      ical(
        'BEGIN:VTIMEZONE',
        'TZID:Asia/\u212Aolkata',
        'BEGIN:STANDARD',
        'DTSTART:19700101T000000',
        'TZOFFSETFROM:+0530',
        'TZOFFSETTO:+0530',
        'END:STANDARD',
        'END:VTIMEZONE',
        'BEGIN:VEVENT',
        'UID:k',
        'DTSTAMP:20240101T000000Z',
        'DTSTART;TZID=Asia/\u212Aolkata:20240601T100000',
        'END:VEVENT',
      ),
    )
    assert.equal(icalendarCodec.toJSCalendar(kelvin).events[0]?.timeZone, 'Asia/\u212Aolkata')
    assert.equal(ianaZoneFor(`${'/x'.repeat(100)}/America/Argentina/Buenos_Aires`), 'America/Argentina/Buenos_Aires')
    assertLinear(
      (n) => assert.equal(ianaZoneFor(`${'a/'.repeat(n)}x`), null),
      5000,
      'a TZID of many segments is looked up in linear time',
    )
    const [win] = convert(vevent('DTSTART;TZID=W. Europe Standard Time:20240101T100000'))
    assert.equal(win?.timeZone, 'Europe/Berlin')
    assert.throws(
      () => back([{ ...(win as JSCalendarEvent), timeZone: 'Mars/Olympus' }]),
      (e: unknown) => e instanceof GroupwareError && e.reason === 'timezone',
    )
  })
})

describe('JSCalendar → iCalendar for events made in JMAP', () => {
  const base = {
    '@type': 'Event',
    uid: 'j1',
    updated: '2024-01-01T00:00:00Z',
    start: '2024-06-01T10:00:00',
    timeZone: 'Europe/Berlin',
  } as JSCalendarEvent

  it('builds the zones of an event once for all its recurrence overrides', () => {
    const sources = new Set<unknown>()
    const recording = createICalendarCodec({
      expander: {
        expand(_event, _range, o) {
          sources.add(o.timeZones)
          return []
        },
      },
    })
    const overrides = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`2024-06-${String(i + 2).padStart(2, '0')}T10:00:00`, { title: `o${i}` }]),
    )
    recording.fromJSCalendar([
      {
        ...base,
        timeZone: 'Own',
        recurrenceRule: { frequency: 'daily' },
        recurrenceOverrides: overrides,
        iCalendar: {
          name: 'vevent',
          components: [
            [
              'vtimezone',
              [['tzid', {}, 'text', 'Own']],
              [
                [
                  'standard',
                  [
                    ['dtstart', {}, 'date-time', '1970-01-01T00:00:00'],
                    ['tzoffsetfrom', {}, 'utc-offset', '+02:00'],
                    ['tzoffsetto', {}, 'utc-offset', '+02:00'],
                  ],
                  [],
                ],
              ],
            ],
          ],
        },
      } as JSCalendarEvent,
    ])
    assert.equal(sources.size, 1)
  })

  it('reads the VTIMEZONE of a series once and copies it for no override', () => {
    let walks = 0
    const unusable: JCalComponent[] = [['standard', [['dtstart', {}, 'date-time', '1970-01-01T00:00:00']], []]]
    const observances = new Proxy(unusable, {
      get(target, key, receiver) {
        if (key === Symbol.iterator) walks++
        return Reflect.get(target, key, receiver)
      },
    })
    const overrides = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [
        `2024-06-${String(i + 2).padStart(2, '0')}T10:00:00`,
        i % 2 ? {} : { title: 'o' },
      ]),
    )
    // a Proxy cannot be copied: each override of the series is built without copying the VTIMEZONE
    icalendarCodec.fromJSCalendar([
      {
        ...base,
        timeZone: 'Null Zone',
        recurrenceRule: { frequency: 'daily' },
        recurrenceOverrides: overrides,
        iCalendar: { name: 'vevent', components: [['vtimezone', [['tzid', {}, 'text', 'Null Zone']], observances]] },
      } as JSCalendarEvent,
    ])
    assert.equal(walks, 1)
  })

  it('shares the sub-components of a series with its overrides instead of copying them', () => {
    // a Proxy cannot be copied: building an override must not copy the series' sub-components
    const shared: JCalComponent = new Proxy(['x-j', [], []] as JCalComponent, {})
    const vevents = icalendarCodec
      .fromJSCalendar([
        {
          ...base,
          recurrenceRule: { frequency: 'daily' },
          recurrenceOverrides: {
            '2024-06-02T10:00:00': { title: 'kept' },
            '2024-06-03T10:00:00': { title: 'dropped', 'iCalendar/components': null },
          },
          iCalendar: { name: 'vevent', components: [shared] },
        } as JSCalendarEvent,
      ])[2]
      .filter((c) => c[0] === 'vevent')
    assert.deepEqual(
      vevents.map((c) => [c[1].find((p) => p[0] === 'summary')?.[3], c[2].filter((s) => s === shared).length]),
      [
        [undefined, 1],
        ['kept', 1],
        ['dropped', 0],
      ],
    )
  })

  it('shares the properties and participants of a series with its overrides instead of copying them', () => {
    // a Proxy cannot be copied: building an override must copy only what its patch changes
    const xprop: JCalProperty = new Proxy(['x-p', {}, 'unknown', 'kept'] as JCalProperty, {})
    const attendee: Participant = new Proxy({ '@type': 'Participant', calendarAddress: 'mailto:a@example.com' }, {})
    const vevents = icalendarCodec
      .fromJSCalendar([
        {
          ...base,
          recurrenceRule: { frequency: 'daily' },
          participants: { a: attendee },
          recurrenceOverrides: {
            '2024-06-02T10:00:00': { title: 'shared' },
            '2024-06-03T10:00:00': { 'iCalendar/properties': null, 'participants/a/name': 'Ann' },
          },
          iCalendar: { name: 'vevent', properties: [xprop] },
        } as JSCalendarEvent,
      ])[2]
      .filter((c) => c[0] === 'vevent')
    assert.deepEqual(
      vevents.map((c) => [
        c[1].filter((p) => p === xprop).length,
        c[1].find((p) => p[0] === 'attendee')?.[1].cn ?? null,
      ]),
      [
        [1, null],
        [1, null],
        [0, 'Ann'],
      ],
    )
    assert.equal(attendee.name, undefined, 'the series keeps its own participant')
  })

  it('tells the instances of a minutely series from RDATEs', () => {
    const series = {
      ...base,
      recurrenceRule: { frequency: 'minutely' },
      recurrenceOverrides: { '2024-06-01T10:05:00': { title: 'moved' }, '2024-06-01T10:05:30': {} },
    } as JSCalendarEvent
    const [main, ...overrides] = icalendarCodec.fromJSCalendar([series])[2].filter((c) => c[0] === 'vevent')
    assert.deepEqual(
      main?.[1].filter((p) => p[0] === 'rdate').map((p) => p[3]),
      ['2024-06-01T10:05:30'],
    )
    assert.deepEqual(
      overrides.map((c) => c[1].find((p) => p[0] === 'recurrence-id')?.[3]),
      ['2024-06-01T10:05:00'],
    )
    const custom = icalendarCodec.toJSCalendar(
      parseICalendar(
        ical(
          'BEGIN:VTIMEZONE',
          'TZID:Plus Three',
          'BEGIN:STANDARD',
          'DTSTART:19700101T000000',
          'TZOFFSETFROM:+0300',
          'TZOFFSETTO:+0300',
          'END:STANDARD',
          'END:VTIMEZONE',
          'BEGIN:VEVENT',
          'UID:c',
          'DTSTAMP:20240101T000000Z',
          'DTSTART;TZID=Plus Three:20240601T100000',
          'RRULE:FREQ=MINUTELY',
          'END:VEVENT',
          'BEGIN:VEVENT',
          'UID:c',
          'DTSTAMP:20240101T000000Z',
          'RECURRENCE-ID;TZID=Plus Three:20240601T100500',
          'DTSTART;TZID=Plus Three:20240601T100500',
          'SUMMARY:moved',
          'END:VEVENT',
        ),
      ),
    ).events
    const [customMain, ...customOverrides] = icalendarCodec.fromJSCalendar(custom)[2].filter((c) => c[0] === 'vevent')
    assert.equal(customOverrides.length, 1)
    assert.equal(
      customMain?.[1].find((p) => p[0] === 'rdate'),
      undefined,
      'the instance is found in its own zone',
    )
    const { timeZone: _z, ...floating } = series
    const [, ...floatingOverrides] = icalendarCodec.fromJSCalendar([floating])[2].filter((c) => c[0] === 'vevent')
    assert.equal(floatingOverrides.length, 1)
  })

  it('builds the VTIMEZONE of a series over years 1 to 9999 from the years time zones change in', () => {
    const series = {
      ...base,
      start: '0001-01-01T09:00:00',
      recurrenceRule: { frequency: 'yearly', until: '9999-01-01T09:00:00' },
    } as JSCalendarEvent
    const vtz = back([series])[2].find((c) => c[0] === 'vtimezone')
    assert.ok(vtz)
    const starts = vtz[2].map((o) => String(o[1].find((p) => p[0] === 'dtstart')?.[3]))
    assert.ok(
      starts.every((s) => s >= '1799' && s < '2102'),
      starts.join(' '),
    )
    const zone = vtimezoneZone(vtz)
    for (const local of ['1950-07-01T09:00:00', '2026-07-01T09:00:00', '2026-12-01T09:00:00', '2500-07-01T09:00:00'])
      assert.equal(zone?.toUtc(localMs(local)), intlTimeZones.toUtc('Europe/Berlin', local), local)
  })

  it('writes a valid VALARM for a new alert and the PRODID, METHOD and DTSTAMP it needs', () => {
    const j = back(
      [
        {
          ...base,
          updated: undefined,
          alerts: {
            n1: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT10M' }, action: 'email' },
            n2: { '@type': 'Alert', trigger: { '@type': 'X-Trigger' } },
          },
        } as unknown as JSCalendarEvent,
      ],
      { method: 'request', prodId: '-//Me//EN' },
    )
    const out = text(j)
    for (const l of [
      'PRODID:-//Me//EN',
      'METHOD:REQUEST',
      'UID:n1',
      'ACTION:EMAIL',
      'DESCRIPTION:Reminder',
      'SUMMARY:Reminder',
      'TRIGGER:PT0S',
      'ACTION:DISPLAY',
    ])
      assert.ok(out.includes(l), `${l} in ${out}`)
    assert.match(out, /DTSTAMP:\d{8}T\d{6}Z/)
    assert.match(
      text(back([{ ...base, prodId: undefined } as unknown as JSCalendarEvent])),
      /PRODID:-\/\/Haraka\/\/Haraka v4\/\/EN/,
    )
    assert.match(text(back([])), /PRODID:-\/\/Haraka/)
  })

  it('chooses DATE, UTC, floating or TZID forms (§3.2)', () => {
    const form = (e: Partial<JSCalendarEvent>) =>
      text(back([{ ...base, ...e } as JSCalendarEvent])).match(/BEGIN:VEVENT[\s\S]*?(DTSTART[^\r]*)/)?.[1]
    assert.equal(
      form({ timeZone: undefined, showWithoutTime: true, start: '2024-06-01T00:00:00', duration: 'P1D' }),
      'DTSTART;VALUE=DATE:20240601',
    )
    assert.equal(
      form({ timeZone: undefined, showWithoutTime: true, start: '2024-06-01T09:00:00' }),
      'DTSTART:20240601T090000',
    )
    assert.equal(form({ timeZone: 'Etc/UTC' }), 'DTSTART:20240601T100000Z')
    assert.equal(
      form({ timeZone: 'Etc/UTC', endTimeZone: 'Europe/Berlin', duration: 'PT1H' }),
      'DTSTART;TZID=Etc/UTC:20240601T100000',
    )
    assert.equal(form({}), 'DTSTART;TZID=Europe/Berlin:20240601T100000')
    const all = text(
      back([
        {
          ...base,
          timeZone: undefined,
          showWithoutTime: true,
          start: '2024-06-01T00:00:00',
          duration: 'P3D',
          recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'yearly', byMonth: ['6', '7L'] },
        } as JSCalendarEvent,
      ]),
    )
    assert.match(all, /DURATION:P3D/)
    assert.match(all, /RRULE:FREQ=YEARLY;BYMONTH=6,7L/)
  })

  it('writes RDATE or an override for a new recurrence id (§3.2 remarks)', () => {
    const ev = {
      ...base,
      recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'daily' },
      recurrenceOverrides: { '2024-06-03T10:00:00': { title: 'moved' }, '2024-06-04T10:00:00': {} },
    } as JSCalendarEvent
    const plain = text(back([ev]))
    assert.doesNotMatch(plain, /RDATE/)
    assert.equal(plain.match(/BEGIN:VEVENT/g)?.length, 2)
    const told = text(
      back([ev], { isRuleInstance: (_e: JSCalendarEvent, rid: string) => rid !== '2024-06-04T10:00:00' }),
    )
    assert.match(told, /RDATE;TZID=Europe\/Berlin:20240604T100000/)
    const norule = text(back([{ ...base, recurrenceOverrides: { '2024-06-05T10:00:00': {} } } as JSCalendarEvent]))
    assert.match(norule, /RDATE;TZID=Europe\/Berlin:20240605T100000/)
    const utc = text(
      back([
        {
          ...base,
          timeZone: 'Etc/UTC',
          recurrenceOverrides: { '2024-06-05T10:00:00': { excluded: true } },
        } as JSCalendarEvent,
      ]),
    )
    assert.match(utc, /EXDATE:20240605T100000Z/)
    assert.throws(
      () => back([{ ...ev, recurrenceOverrides: { '2024-06-03T10:00:00': { 'nothing/here': 1 } } } as JSCalendarEvent]),
      (e: unknown) => e instanceof GroupwareError && e.reason === 'recurrence',
    )
  })

  it('converts SCHEDULE-STATUS to scheduleStatus (RFC 8984 §4.4.6), one or several codes', () => {
    const [ev] = convert(
      vevent(
        'DTSTART:20240601T100000Z',
        'ORGANIZER:mailto:org@example.com',
        'ATTENDEE;SCHEDULE-STATUS=1.1:mailto:a@x',
        'ATTENDEE;SCHEDULE-STATUS="3.7","5.3":mailto:b@x',
        'ATTENDEE:mailto:c@x',
      ),
    )
    assert.ok(ev)
    const by = (a: string) => Object.values(ev.participants ?? {}).find((p) => p.calendarAddress === a)
    assert.deepEqual(
      ['mailto:a@x', 'mailto:b@x', 'mailto:c@x'].map((a) => by(a)?.scheduleStatus),
      [['1.1'], ['3.7', '5.3'], undefined],
    )
    const out = text(back([ev]))
    assert.match(out, /ATTENDEE;SCHEDULE-STATUS=1\.1:mailto:a@x/)
    assert.match(out, /ATTENDEE;SCHEDULE-STATUS="?3\.7"?,"?5\.3"?:mailto:b@x/)
    stable([ev])
  })

  it('writes participants that only the ORGANIZER or a PARTICIPANT can hold', () => {
    const out = text(
      back([
        {
          ...base,
          organizerCalendarAddress: 'mailto:o@x',
          sentBy: 's@x',
          participants: {
            own: { '@type': 'Participant', calendarAddress: 'mailto:o@x', name: 'Org', isOwner: true },
            room: { '@type': 'Participant', name: 'Room without address' },
            web: {
              '@type': 'Participant',
              calendarAddress: 'mailto:w@x',
              links: { l: { '@type': 'Link', href: 'https://w' } },
              description: 'about',
            },
          },
          relatedTo: { other: { '@type': 'Relation', relation: { next: true, child: true } } },
          links: { l1: { '@type': 'Link', href: 'https://x', 'example.com:k': 1 } },
          'example.com:top': 'v',
        } as unknown as JSCalendarEvent,
      ]),
    )
    for (const l of [
      'ORGANIZER;JSID=own;CN=Org;SENT-BY="mailto:s@x":mailto:o@x',
      'BEGIN:PARTICIPANT',
      'UID:room',
      'SUMMARY:Room without address',
      'ATTENDEE;JSID=web:mailto:w@x',
      'DESCRIPTION:about',
      'RELATED-TO;RELTYPE=NEXT,CHILD:other',
      'JSPROP;JSPTR="links/l1/example.com:k":1',
      'JSPROP;JSPTR="example.com:top":"v"',
    ])
      assert.ok(out.includes(l), `${l} in ${out}`)
    assert.doesNotMatch(out, /ATTENDEE[^\r]*mailto:o@x/)
  })

  it('writes coordinates that are not a two-number geo: URI as a VLOCATION', () => {
    const out = text(
      back([
        {
          ...base,
          locations: {
            l: { '@type': 'Location', name: 'Here', coordinates: 'geo:1,2' },
            m: { '@type': 'Location', coordinates: 'geo:3,4' },
          },
        } as unknown as JSCalendarEvent,
      ]),
    )
    assert.match(out, /LOCATION;JSID=l:Here/)
    assert.match(out, /BEGIN:VLOCATION/)
    assert.match(
      text(
        back([
          {
            ...base,
            locations: { l: { '@type': 'Location', name: 'Here', coordinates: 'urn:x' } },
          } as unknown as JSCalendarEvent,
        ]),
      ),
      /COORDINATES:urn:x/,
    )
  })
})

describe('time helpers', () => {
  it('parses and formats durations', () => {
    assert.deepEqual(durationParts('-P1W2DT3H4M5S'), { negative: true, days: 9, seconds: 3 * 3600 + 4 * 60 + 5 })
    assert.equal(durationParts('P'), null)
    assert.equal(durationParts('PT'), null)
    assert.equal(formatDuration(0, 0), 'PT0S')
    assert.equal(formatDuration(1, 3661, true), '-P1DT1H1M1S')
    assert.equal(formatDuration(2, 0), 'P2D')
  })

  it('resolves wall-clock times in IANA zones (RFC 5545 §3.3.5)', () => {
    assert.ok(Number.isNaN(localMs('soon')))
    assert.equal(localMs('0050-06-01T12:00:00'), Date.parse('0050-06-01T12:00:00Z'))
    // Berlin local mean time, +0:53:28, also in the years Date.UTC reads as 1900–1999
    assert.equal(intlTimeZones.offset('Europe/Berlin', Date.parse('0050-06-01T12:00:00Z')), 3208_000)
    assert.equal(intlTimeZones.toUtc('Nowhere/Zone', '2024-01-01T00:00:00'), null)
    assert.equal(intlTimeZones.toUtc('Europe/Berlin', 'soon'), null)
    assert.equal(intlTimeZones.offset('+01:00', 0), null)
    assert.equal(intlTimeZones.toUtc('Europe/Berlin', '2024-03-31T02:30:00'), Date.UTC(2024, 2, 31, 1, 30))
    assert.equal(intlTimeZones.toUtc('Europe/Berlin', '2024-10-27T02:30:00'), Date.UTC(2024, 9, 27, 0, 30))
  })

  it('applies patches and refuses a pointer without a parent', () => {
    assert.deepEqual(applyPatch({ a: { b: 1 }, c: 2 }, { 'a/b': 3, c: null, '/d': 4 }), { a: { b: 3 }, d: 4 })
    assert.throws(() => applyPatch({ a: 1 }, { 'a/b': 1 }))
  })

  it('uses a caller time-zone source', () => {
    const fixed: TimeZoneSource = { offset: () => 3600_000, toUtc: (_z, l) => Date.parse(`${l}Z`) - 3600_000 }
    const [ev] = toJSCalendar(
      parseICalendar(vevent('DTSTART;TZID=Europe/Berlin:20240101T100000', 'DTEND;TZID=Europe/Berlin:20240101T120000')),
      fixed,
    ).events
    assert.equal(ev?.duration, 'PT2H')
  })
})

describe('conversion edge cases', () => {
  it('reads lookup tables and keys from the data as own properties only', () => {
    const [ev] = convert(
      vevent(
        'DTSTART:20240601T100000Z',
        'ATTENDEE;JSID=__proto__:mailto:a@example.com',
        'RELATED-TO:__proto__',
        'RELATED-TO:constructor',
      ),
    )
    assert.ok(ev?.participants && Object.hasOwn(ev.participants, '__proto__'))
    assert.equal(
      Object.getOwnPropertyDescriptor(ev.participants, '__proto__')?.value.calendarAddress,
      'mailto:a@example.com',
    )
    assert.deepEqual(Object.keys(ev.relatedTo ?? {}), ['__proto__', 'constructor'])
    const out = text(
      back([
        {
          ...base,
          privacy: 'toString',
          participants: {
            p: {
              calendarAddress: 'mailto:b@example.com',
              kind: 'constructor',
              participationStatus: 'valueOf',
              role: 'hasOwnProperty',
            },
          },
        },
      ]),
    )
    assert.ok(out.includes('CLASS:PRIVATE'), out)
    assert.ok(out.includes('CUTYPE=CONSTRUCTOR;PARTSTAT=VALUEOF;ROLE=HASOWNPROPERTY'), out)
    assert.equal(ianaZoneFor('constructor'), null)
  })

  it('pairs RECURRENCE-ID components with their main component in linear time', () => {
    const at = (i: number) => new Date(Date.UTC(2024, 0, 1) + i * 3600_000).toISOString().slice(0, 19)
    const instance = (i: number): JCal => [
      'vevent',
      [
        ['uid', {}, 'text', 'u'],
        ['recurrence-id', {}, 'date-time', at(i)],
        ['dtstart', {}, 'date-time', at(i)],
      ],
      [],
    ]
    const convert = (n: number) => {
      const comps = Array.from({ length: n }, (_, i) => instance(i))
      assert.equal(toJSCalendar(['vcalendar', [], comps]).events.length, n)
    }
    assertLinear(convert, 4000, 'stand-alone instances do not each scan every component')
    const noUid: JCal = [
      'vcalendar',
      [],
      [
        [
          'vevent',
          [
            ['dtstart', {}, 'date-time', at(0)],
            ['rrule', {}, 'recur', { freq: 'DAILY' }],
          ],
          [],
        ],
        ['vevent', [['recurrence-id', {}, 'date-time', at(24)]], []],
      ],
    ]
    assert.deepEqual(Object.keys(toJSCalendar(noUid).events[0]?.recurrenceOverrides ?? {}), [at(24)])
  })

  const base = {
    '@type': 'Event',
    uid: 'e',
    updated: '2024-01-01T00:00:00Z',
    start: '2024-06-01T00:00:00',
  } as JSCalendarEvent

  it('compares deeply, arrays against objects included', () => {
    assert.equal(deepEqual([1], { 0: 1 }), false)
    assert.equal(deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), true)
    assert.equal(deepEqual({ a: 1 }, { a: 1, b: 2 }), false)
  })

  it('reads EXDATE in another zone, SENT-BY that is no address, overrides of a main with preserved properties', () => {
    const events = convert(
      ical(
        'BEGIN:VEVENT',
        'UID:z',
        'DTSTART:20240601T100000Z',
        'RRULE:FREQ=DAILY',
        'EXDATE;TZID=Europe/Berlin:20240602T120000',
        'ORGANIZER;SENT-BY="mailto:noat":mailto:o@x',
        'X-KEEP:1',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'UID:z',
        'RECURRENCE-ID:20240603T100000Z',
        'DTSTART:20240603T110000Z',
        'X-KEEP:1',
        'END:VEVENT',
      ),
    )
    const ev = events[0] as JSCalendarEvent
    assert.deepEqual(ev.recurrenceOverrides?.['2024-06-02T10:00:00'], { excluded: true })
    assert.equal(ev.sentBy, undefined)
    assert.deepEqual(ev.recurrenceOverrides?.['2024-06-03T10:00:00'], {
      start: '2024-06-03T11:00:00',
      organizerCalendarAddress: null,
      participants: null,
      'iCalendar/convertedProperties': null,
    })
    const [only] = convert(
      ical(
        'BEGIN:VEVENT',
        'UID:y',
        'DTSTART:20240601T100000Z',
        'RRULE:FREQ=DAILY',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'UID:y',
        'RECURRENCE-ID:20240602T100000Z',
        'DTSTART:20240602T100000Z',
        'END:VEVENT',
      ),
    )
    assert.deepEqual(only?.recurrenceOverrides, { '2024-06-02T10:00:00': {} })
    const [kept] = convert(
      ical(
        'BEGIN:VEVENT',
        'UID:w',
        'DTSTART:20240601T100000Z',
        'RRULE:FREQ=DAILY',
        'X-A:1',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'UID:w',
        'RECURRENCE-ID:20240605T100000Z',
        'DTSTART:20240605T100000Z',
        'END:VEVENT',
      ),
    )
    assert.deepEqual(kept?.recurrenceOverrides?.['2024-06-05T10:00:00'], { iCalendar: null })
  })

  it('writes a date form only when every time is midnight, and tolerates odd durations', () => {
    const date = text(back([{ ...base, showWithoutTime: true, duration: 'P1X' } as JSCalendarEvent]))
    assert.match(date, /DTSTART:20240601T000000\r\n/)
    const viaEnd = back([
      { ...base, timeZone: 'Europe/Berlin', endTimeZone: 'Asia/Tokyo', duration: 'bad' } as JSCalendarEvent,
    ])
    assert.match(text(viaEnd), /DTEND;TZID=Asia\/Tokyo:20240601T070000/)
    const negative = back([
      { ...base, timeZone: 'Europe/Berlin', endTimeZone: 'Asia/Tokyo', duration: '-P1DT1H' } as JSCalendarEvent,
    ])
    assert.match(text(negative), /DTEND;TZID=Asia\/Tokyo:20240531T060000/)
  })

  it('writes STYLED-DESCRIPTION when the event came from one', () => {
    const styled = {
      '@type': 'ICalComponent',
      name: 'vevent',
      convertedProperties: { description: { '@type': 'ICalProperty', name: 'styled-description' } },
    }
    assert.match(
      text(back([{ ...base, description: 'd', iCalendar: styled } as unknown as JSCalendarEvent])),
      /STYLED-DESCRIPTION;FMTTYPE=text\/plain:d/,
    )
  })

  it('keeps a VLOCATION UID apart from its id', () => {
    const out = text(
      back([
        {
          ...base,
          locations: {
            k: {
              '@type': 'Location',
              name: 'Hall',
              iCalendar: { '@type': 'ICalComponent', name: 'vlocation', properties: [['uid', {}, 'text', 'u9']] },
            },
          },
        } as unknown as JSCalendarEvent,
      ]),
    )
    assert.match(out, /BEGIN:VLOCATION\r\nJSID:k\r\nNAME:Hall\r\nUID:u9\r\nEND:VLOCATION/)
  })

  it('refuses prototype-polluting pointers in JSPROP and applyPatch', () => {
    try {
      convert(
        ical(
          'BEGIN:VEVENT',
          'UID:proto-test',
          'DTSTART:20240601T100000Z',
          'JSPROP;JSPTR="__proto__/pollutedJsprop":true',
          'JSPROP;JSPTR="constructor/prototype/pollutedCtor":true',
          'END:VEVENT',
        ),
      )
      assert.equal(({} as Record<string, unknown>).pollutedJsprop, undefined)
      assert.equal(({} as Record<string, unknown>).pollutedCtor, undefined)
      assert.throws(() => applyPatch(base, { '__proto__/pollutedPatch': true }), /unsafe|parent/)
      assert.throws(() => applyPatch(base, { 'constructor/prototype/pollutedPatch': true }), /unsafe|parent/)
      assert.throws(() => applyPatch(base, JSON.parse('{"__proto__":{"pollutedPatch":true}}')), /unsafe|parent/)
      assert.equal(({} as Record<string, unknown>).pollutedPatch, undefined)
    } finally {
      delete (Object.prototype as Record<string, unknown>).pollutedJsprop
      delete (Object.prototype as Record<string, unknown>).pollutedCtor
      delete (Object.prototype as Record<string, unknown>).pollutedPatch
    }
  })
})
