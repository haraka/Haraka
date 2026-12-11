import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, PrincipalId } from 'haraka/core'
import { groupwareParser, icalendarCodec, type JCal } from '#groupware'
import {
  alarmsOf,
  alertsOf,
  ownerPart,
  perUserOnly,
  perUserOverlay,
  perUserRow,
  withPerUser,
} from '../../src/dav/per-user.ts'
import { davWorld } from './support.ts'

const parse = (text: string): JCal => icalendarCodec.parse(new TextEncoder().encode(text))
const serial = (ical: JCal) => new TextDecoder().decode(icalendarCodec.serialize(ical))

const alarm = (d: string) => ['BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${d}`, 'TRIGGER:-PT5M', 'END:VALARM']
const recurring = (o: { master?: string[]; override?: string[]; transp?: string } = {}) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//t//EN',
    'BEGIN:VEVENT',
    'UID:r',
    'DTSTAMP:20260101T000000Z',
    'DTSTART:20260601T100000Z',
    'DTEND:20260601T110000Z',
    'RRULE:FREQ=DAILY;COUNT=3',
    'SUMMARY:Daily',
    ...(o.transp ? [`TRANSP:${o.transp}`] : []),
    ...(o.master ?? []),
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:r',
    'DTSTAMP:20260101T000000Z',
    'RECURRENCE-ID:20260602T100000Z',
    'DTSTART:20260602T120000Z',
    'DTEND:20260602T130000Z',
    'SUMMARY:Daily',
    ...(o.override ?? []),
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n')

describe('per-user calendar data', () => {
  it('reads a recurring event per user: alarms of the master and of an override, TRANSP of the user', () => {
    const owner = parse(recurring({ master: alarm('owner') }))
    const mine = parse(recurring({ master: alarm('mine'), override: alarm('once'), transp: 'TRANSPARENT' }))
    assert.equal(perUserOnly(owner, mine), true)
    const row = perUserRow(owner, mine)
    assert.equal(row.freeBusyStatus, 'free')
    assert.deepEqual(Object.keys(row.overrides ?? {}), ['2026-06-02T10:00:00'])
    const seen = serial(withPerUser(owner, row))
    assert.match(seen, /DESCRIPTION:mine/)
    assert.match(seen, /DESCRIPTION:once/)
    assert.doesNotMatch(seen, /owner/)
    // the override follows the user's TRANSP of the master
    assert.equal(seen.match(/TRANSP:TRANSPARENT/g)?.length, 2)
    // without a row the user sees no alarm at all, and the owner's TRANSP
    assert.doesNotMatch(serial(withPerUser(owner, undefined)), /VALARM|TRANSP/)
    assert.equal(perUserOnly(owner, parse(recurring({ override: ['LOCATION:x'] }))), false)
  })

  it('keeps the owner part of a change: the owner alarms and TRANSP, none on a new event', () => {
    const owner = parse(recurring({ master: alarm('owner'), transp: 'OPAQUE' }))
    const change = parse(
      recurring({ master: alarm('mine'), transp: 'TRANSPARENT' }).replace('SUMMARY:Daily', 'SUMMARY:Moved'),
    )
    const kept = serial(ownerPart(owner, change))
    assert.match(kept, /SUMMARY:Moved/)
    assert.match(kept, /DESCRIPTION:owner/)
    assert.match(kept, /TRANSP:OPAQUE/)
    assert.doesNotMatch(kept, /mine|TRANSPARENT/)
    assert.doesNotMatch(serial(ownerPart(null, change)), /VALARM/)
  })

  it('turns VALARMs into JSCalendar alerts and back; a stand-alone override keys by its RECURRENCE-ID', () => {
    const c = parse(recurring({ master: alarm('a') }))[2][0]
    const alerts = alertsOf(c as never)
    assert.equal(Object.keys(alerts).length, 1)
    assert.equal(alarmsOf(alerts).length, 1)
    assert.deepEqual(alarmsOf({}), [])
    const lone = parse(recurring({ override: alarm('x') }).replace('RRULE:FREQ=DAILY;COUNT=3\r\n', ''))
    assert.deepEqual(Object.keys(perUserRow(null, lone).overrides ?? {}), ['2026-06-02T10:00:00'])
  })

  it("overlays a sharee's reads by id and by query, and leaves the owner's view as it is", async () => {
    const { sharing } = davWorld()
    const alice = await sharing.actor('p-alice' as PrincipalId)
    const own = await sharing.openGroupware(alice, 'acct-alice' as AccountId)
    assert.equal(perUserOverlay(own), own)
    const cal = await own.collectionByName('calendar', 'default')
    const bytes = new TextEncoder().encode(recurring({ master: alarm('owner') }))
    const window = { start: Date.UTC(2026, 0, 1), end: Date.UTC(2027, 0, 1) }
    const parsed = groupwareParser.parseObject('calendar', bytes, 'r.ics', { window })
    const put = await own.put(cal?.id as never, 'r.ics', bytes, parsed, {
      precondition: { type: 'none' },
      contentType: 'text/calendar',
      origin: { via: 'caldav', session: null, principal: null },
    })
    await own.setAcl(
      cal?.id as never,
      { identifier: 'p-bob', rights: 'lrs' },
      { via: 'caldav', session: null, principal: null },
    )
    const bob = perUserOverlay(
      await sharing.openGroupware(await sharing.actor('p-bob' as PrincipalId), 'acct-alice' as AccountId),
    )
    const [byId] = await bob.getById([put.id], { data: true })
    assert.doesNotMatch(new TextDecoder().decode(byId?.data), /owner/)
    assert.notEqual(byId?.etag, put.etag)
    for await (const page of bob.query({ kind: 'calendar', collections: null }, { parsed: true }))
      for (const hit of page) assert.doesNotMatch(JSON.stringify(hit.parsed), /owner/)
  })
})
