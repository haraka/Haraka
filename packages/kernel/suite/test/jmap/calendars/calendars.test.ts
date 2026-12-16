import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { type CollectionId, groupwareParser, indexWindow } from '#groupware'
import { JmapAccount } from '../../../src/jmap/account.ts'
import { recordCalendarEventNotification } from '../../../src/jmap/calendars/index.ts'
import { instanceId } from '../../../src/jmap/calendars/event.ts'
import { ALICE, type Harness, harness, type Json, only } from '../support.ts'

const A = ALICE.accountId
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars', 'urn:ietf:params:jmap:calendars:parse']
const CALDAV = { via: 'caldav', session: null, principal: null } as const
const crlf = (s: string) => s.replace(/\n/g, '\r\n')

/** The IETF 119 agenda entry behind draft-35 Figure 19. */
const AGENDA = crlf(`BEGIN:VCALENDAR
VERSION:2.0
METHOD:PUBLISH
PRODID:-//IETF//datatracker.ietf.org ical agenda//EN
BEGIN:VEVENT
UID:ietf-119-16811-jmap
SEQUENCE:2
DTSTAMP:20240209T224926Z
DTSTART;TZID=Australia/Brisbane:20240319T130000
DURATION:PT2H
SUMMARY:jmap - JSON Mail Access Protocol
LOCATION:P3, Brisbane Convention Centre
STATUS:CONFIRMED
DESCRIPTION:Session II\\n\\nPlease sign the blue sheets!
END:VEVENT
END:VCALENDAR
`)

describe('JMAP Calendars (draft-ietf-jmap-calendars-35)', () => {
  let h: Harness
  let work: string
  let priv: string
  const call = (calls: unknown[][]) => h.call(calls, { using: USING })
  const one = async (name: string, args: Json) => only(await call([[name, { accountId: A, ...args }, 'c']]))
  before(async () => {
    h = await harness()
  })
  after(() => h.close())

  it('advertises the capabilities (§1.5)', async () => {
    const s = (await (await h.fetch('/jmap/session')).json()) as Json
    assert.deepEqual(s.capabilities['urn:ietf:params:jmap:calendars'], {})
    assert.deepEqual(s.capabilities['urn:ietf:params:jmap:calendars:parse'], {})
    assert.deepEqual(s.accounts[A].accountCapabilities['urn:ietf:params:jmap:calendars'], {
      maxCalendarsPerEvent: 1,
      minDateTime: '1900-01-01T00:00:00Z',
      maxDateTime: '2199-12-31T23:59:59Z',
      maxExpandedQueryDuration: 'P400D',
      maxParticipantsPerEvent: 100,
      mayCreateCalendar: true,
    })
    assert.equal(s.primaryAccounts['urn:ietf:params:jmap:calendars'], A)
  })

  it('creates calendars and changes the default (§4.3, Figures 16-17)', async () => {
    const got = await one('Calendar/get', {})
    assert.equal(got.list.length, 1)
    const def = got.list[0]
    assert.equal(def.isDefault, true)
    assert.equal(def.myRights.mayWriteAll, true)
    // free/busy for everyone in the tenant, the default template
    assert.deepEqual(Object.keys(def.shareWith), ['anyone'])
    assert.equal(def.shareWith.anyone.mayReadFreeBusy, true)
    assert.equal(def.shareWith.anyone.mayReadItems, false)
    const r = await one('Calendar/set', {
      create: {
        work: {
          name: 'Work',
          sortOrder: 4,
          color: '#ff0000',
          timeZone: 'Australia/Melbourne',
          defaultAlertsWithTime: {
            '631BE24C-A3B6-11EC-BF4C-B027680D752E': {
              '@type': 'Alert',
              action: 'display',
              trigger: { '@type': 'OffsetTrigger', offset: '-PT1H', relativeTo: 'start' },
            },
          },
        },
        priv: { name: 'Private', sortOrder: 12, isVisible: false },
        bad: { name: '', color: 'not a colour!', timeZone: 'Mars/Olympus' },
        abs: {
          name: 'x',
          defaultAlertsWithoutTime: { a: { trigger: { '@type': 'AbsoluteTrigger', when: '2020-01-01T00:00:00Z' } } },
        },
        ro: { name: 'x', isDefault: true },
        shared: { name: 'x', shareWith: { nobody: { mayReadItems: true } } },
      },
      onSuccessSetIsDefault: '#work',
    })
    assert.deepEqual(r.notCreated.bad.properties.toSorted(), ['color', 'name', 'timeZone'])
    assert.deepEqual(r.notCreated.abs.properties, ['defaultAlertsWithoutTime'])
    assert.equal(r.notCreated.ro.type, 'invalidProperties')
    assert.equal(r.notCreated.shared.type, 'invalidProperties')
    // a failed create leaves the default where it was
    assert.equal(r.created.work.isDefault, false)
    work = r.created.work.id
    priv = r.created.priv.id
    assert.equal(r.created.priv.isVisible, false)
    // Figure 16-17
    const d = await one('Calendar/set', { onSuccessSetIsDefault: work })
    assert.deepEqual(d.updated, { [work]: { isDefault: true }, [def.id]: { isDefault: false } })
    const all = (await one('Calendar/get', { properties: ['name', 'isDefault', 'timeZone', 'defaultAlertsWithTime'] }))
      .list
    const w = all.find((c: Json) => c.id === work)
    assert.equal(w.timeZone, 'Australia/Melbourne')
    assert.equal(w.defaultAlertsWithTime['631BE24C-A3B6-11EC-BF4C-B027680D752E'].trigger.offset, '-PT1H')
    const u = await one('Calendar/set', {
      update: {
        [priv]: { name: 'Private stuff', isDefault: false },
        [work]: { isDefault: false },
        nope: { name: 'x' },
      },
    })
    assert.equal(u.updated[priv], null)
    assert.equal(u.notUpdated[work].type, 'invalidProperties')
    assert.equal(u.notUpdated.nope.type, 'notFound')
    const ch = await one('Calendar/changes', { sinceState: got.state })
    assert.deepEqual(ch.created.toSorted(), [work, priv].toSorted())
    assert.deepEqual(ch.updated, [def.id])
  })

  it('creates an event (§8.2, Figures 9-10)', async () => {
    const party = {
      uid: '5d5776f6-ff8e-4bfd-ab3e-fe2fe5d4fa91',
      calendarIds: { [work]: true },
      title: "Party at Pete's",
      start: '2023-02-03T19:00:00',
      duration: 'PT3H',
      timeZone: 'Australia/Melbourne',
      showWithoutTime: false,
      participants: {
        '1': {
          '@type': 'Participant',
          name: 'Alice Example',
          calendarAddress: 'mailto:alice@example.com',
          kind: 'individual',
          isOwner: true,
          participationStatus: 'accepted',
        },
        '2': {
          '@type': 'Participant',
          name: 'Joe Bloggs',
          calendarAddress: 'mailto:joe@example.com',
          kind: 'individual',
          participationStatus: 'needs-action',
          expectReply: true,
        },
      },
      mayInviteSelf: false,
      mayInviteOthers: false,
      useDefaultAlerts: false,
      alerts: null,
    }
    // iMIP from JMAP is not wired yet: draft-35 §5.9 says refuse rather than drop the invitation
    const refused = await one('CalendarEvent/set', { create: { k559: party }, sendSchedulingMessages: true })
    assert.equal(refused.notCreated.k559.type, 'noSupportedScheduleMethods')
    const r = await one('CalendarEvent/set', { create: { k559: party } })
    const c = r.created.k559
    assert.match(c.id, /^O/)
    assert.equal(c.isOrigin, true)
    assert.equal(c['@type'], 'Event')
    assert.equal(c.version, '2.0')
    assert.match(c.created, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
    assert.equal(c.updated, c.created)
    assert.equal(c.organizerCalendarAddress, 'mailto:alice@example.com')
    assert.equal(c.uid, undefined)
    const ev = (await one('CalendarEvent/get', { ids: [c.id] })).list[0]
    assert.equal(ev.title, "Party at Pete's")
    assert.deepEqual(ev.calendarIds, { [work]: true })
    assert.equal(ev.participants['2'].expectReply, true)
    assert.equal(ev.isDraft, false)
    assert.equal(ev.iCalendar, undefined)
    // CalDAV clients read iCalendar bytes
    const store = await h.groupware.open(A)
    const [o] = await store.getById([c.id], { data: true })
    const text = Buffer.from(o?.data as Uint8Array).toString()
    assert.match(text, /\r\nUID:5d5776f6-ff8e-4bfd-ab3e-fe2fe5d4fa91\r\n/)
    assert.match(text, /\r\nDTSTART;TZID=Australia\/Melbourne:20230203T190000\r\n/)
    assert.match(text, /\r\nORGANIZER[^\r]*mailto:alice@example\.com\r\n/)
    const dup = await one('CalendarEvent/set', { create: { again: party } })
    assert.equal(dup.notCreated.again.type, 'alreadyExists')
    assert.equal(dup.notCreated.again.existingId, c.id)
  })

  it('refuses an event of more than maxParticipantsPerEvent participants besides its organizer (§1.5.1)', async () => {
    const crowd = (invitees: number, uid: string, flags: Record<string, unknown> = {}) => ({
      uid,
      calendarIds: { [work]: true },
      start: '2023-02-03T19:00:00',
      participants: {
        owner: { '@type': 'Participant', calendarAddress: 'mailto:alice@example.com' },
        ...Object.fromEntries(
          Array.from({ length: invitees }, (_, i) => [
            `p${i}`,
            { '@type': 'Participant', calendarAddress: `mailto:p${i}@example.com`, ...flags },
          ]),
        ),
      },
    })
    const r = await one('CalendarEvent/set', {
      create: {
        at: crowd(100, 'crowd-100'),
        over: crowd(101, 'crowd-101'),
        // the owner is who the organizer's address says, never a flag a client sets
        flagged: crowd(20_000, 'crowd-flagged', { isOwner: true }),
        roles: crowd(101, 'crowd-roles', { roles: { owner: true } }),
      },
    })
    const made = Object.values(r.created ?? {}).map((e) => (e as { id: string }).id)
    await one('CalendarEvent/set', { destroy: made })
    assert.deepEqual(Object.keys(r.created ?? {}), ['at'])
    for (const k of ['over', 'flagged', 'roles']) {
      assert.equal(r.notCreated?.[k]?.type, 'invalidProperties', k)
      assert.deepEqual(r.notCreated[k].properties, ['participants'])
    }
  })

  it('refuses an update that grows an organizer event past the limit (§1.5.1)', async () => {
    const people = (n: number) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [
          `p${i}`,
          { '@type': 'Participant', calendarAddress: `mailto:p${i}@example.com` },
        ]),
      )
    const r = await one('CalendarEvent/set', {
      create: {
        e: {
          uid: 'grow-100',
          calendarIds: { [work]: true },
          start: '2023-02-03T19:00:00',
          participants: {
            owner: { '@type': 'Participant', calendarAddress: 'mailto:alice@example.com' },
            ...people(100),
          },
        },
      },
    })
    const id = r.created.e.id
    const u = await one('CalendarEvent/set', {
      update: { [id]: { 'participants/p100': { '@type': 'Participant', calendarAddress: 'mailto:p100@example.com' } } },
    })
    await one('CalendarEvent/set', { destroy: [id] })
    assert.equal(u.notUpdated?.[id]?.type, 'invalidProperties')
    assert.deepEqual(u.notUpdated[id].properties, ['participants'])
  })

  it('counts the ATTENDEEs of the iCalendar written, also those in iCalendar.properties (§1.5.1)', async () => {
    const raw = (n: number) =>
      Array.from({ length: n }, (_, i) => ['attendee', { rsvp: 'TRUE' }, 'cal-address', `mailto:raw${i}@remote.test`])
    const event = (uid: string, n: number) => ({
      uid,
      calendarIds: { [work]: true },
      start: '2023-02-03T19:00:00',
      participants: {
        owner: { '@type': 'Participant', calendarAddress: 'mailto:alice@example.com' },
        bob: { '@type': 'Participant', calendarAddress: 'mailto:bob@remote.test' },
      },
      iCalendar: { '@type': 'ICalComponent', name: 'vevent', properties: raw(n) },
    })
    const r = await one('CalendarEvent/set', {
      create: { at: event('raw-99', 99), over: event('raw-100', 100), flood: event('raw-20000', 20_000) },
    })
    const made = Object.values(r.created ?? {}).map((e) => (e as { id: string }).id)
    await one('CalendarEvent/set', { destroy: made })
    assert.deepEqual(Object.keys(r.created ?? {}), ['at'])
    for (const k of ['over', 'flood']) {
      assert.equal(r.notCreated?.[k]?.type, 'invalidProperties', k)
      assert.deepEqual(r.notCreated[k].properties, ['participants'])
    }
  })

  it('counts distinct invitees across the event and its recurrence overrides (§1.5.1)', async () => {
    const person = (n: number) => ({ '@type': 'Participant', calendarAddress: `mailto:p${n}@example.com` })
    const people = (from: number, n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${from + i}`, person(from + i)]))
    const day = (d: number) => new Date(Date.UTC(2023, 1, 4 + d, 19)).toISOString().slice(0, 19)
    const series = (uid: string, master: number, overrides: readonly (readonly [from: number, n: number])[]) => ({
      uid,
      calendarIds: { [work]: true },
      start: '2023-02-03T19:00:00',
      recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'daily', count: overrides.length + 2 },
      participants: {
        owner: { '@type': 'Participant', calendarAddress: 'mailto:alice@example.com' },
        ...people(0, master),
      },
      recurrenceOverrides: Object.fromEntries(
        overrides.map(([from, n], i) =>
          // one override replaces the map, another patches participants in
          i % 2
            ? [day(i), { participants: people(from, n) }]
            : [day(i), Object.fromEntries(Object.entries(people(from, n)).map(([k, p]) => [`participants/${k}`, p]))],
        ),
      ),
    })
    const r = await one('CalendarEvent/set', {
      create: {
        // the 30 a later override names again are counted once
        at: {
          ...series('series-100', 50, [
            [50, 30],
            [50, 50],
          ]),
        },
        over: series('series-101', 50, [
          [50, 30],
          [50, 51],
        ]),
        // an override that moves p0 to a new address invites one more; one that only patches p1 invites nobody
        moved: {
          ...series('series-moved', 100, []),
          recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'daily', count: 3 },
          recurrenceOverrides: {
            [day(0)]: { 'participants/p1': { '@type': 'Participant', participationStatus: 'declined' } },
            [day(1)]: { 'participants/p0/calendarAddress': 'mailto:new@example.com', title: 'x' },
          },
        },
        wide: series(
          'series-20100',
          100,
          Array.from({ length: 200 }, (_, i) => [100 + i * 100, 100] as const),
        ),
      },
    })
    const made = Object.values(r.created ?? {}).map((e) => (e as { id: string }).id)
    await one('CalendarEvent/set', { destroy: made })
    assert.deepEqual(Object.keys(r.created ?? {}), ['at'])
    for (const k of ['over', 'moved', 'wide']) {
      assert.equal(r.notCreated?.[k]?.type, 'invalidProperties', k)
      assert.deepEqual(r.notCreated[k].properties, ['participants'])
    }
  })
  it('fetches initial data (§8.1, Figures 7-8)', async () => {
    const res = await call([
      ['Calendar/get', { accountId: A }, '0'],
      ['ParticipantIdentity/get', { accountId: A }, '1'],
      [
        'CalendarEvent/query',
        {
          accountId: A,
          timeZone: 'Australia/Melbourne',
          filter: { after: '2023-01-01T00:00:00', before: '2023-02-04T00:00:00' },
        },
        '2',
      ],
      [
        'CalendarEvent/get',
        { accountId: A, '#ids': { resultOf: '2', name: 'CalendarEvent/query', path: '/ids' } },
        '3',
      ],
    ])
    assert.deepEqual(
      res.map((r: Json) => r[0]),
      ['Calendar/get', 'ParticipantIdentity/get', 'CalendarEvent/query', 'CalendarEvent/get'],
    )
    assert.equal(res[0][1].list.length, 3)
    assert.deepEqual(res[1][1].list, [
      { id: res[1][1].list[0].id, name: 'Alice Example', calendarAddress: 'mailto:alice@example.com', isDefault: true },
    ])
    assert.equal(res[2][1].ids.length, 1)
    assert.equal(res[3][1].list[0].title, "Party at Pete's")
    // the event starts at 19:00 Melbourne time, so it is outside a range ending 19:00 that day
    const none = await one('CalendarEvent/query', {
      timeZone: 'Australia/Melbourne',
      filter: { after: '2023-01-01T00:00:00', before: '2023-02-03T19:00:00' },
    })
    assert.deepEqual(none.ids, [])
  })

  it('snoozes an alert (§8.3, Figures 11-15)', async () => {
    const r = await one('CalendarEvent/set', {
      create: {
        tc: {
          calendarIds: { [work]: true },
          uid: 'b6f7e27b-5872-4b52-b457-0242541bb01c',
          title: 'Team catchup',
          start: '2023-02-10T18:00:00',
          timeZone: 'America/New_York',
          duration: 'PT30M',
          useDefaultAlerts: false,
          alerts: {
            '7519a951-1e6f-4a6c-b08b-20dd2e5a89cd': {
              '@type': 'Alert',
              action: 'display',
              trigger: { '@type': 'OffsetTrigger', relativeTo: 'start', offset: '-PT1H' },
            },
          },
        },
      },
    })
    const id = r.created.tc.id
    const got = await one('CalendarEvent/get', {
      ids: [id],
      properties: ['calendarIds', 'title', 'start', 'timeZone', 'useDefaultAlerts', 'alerts'],
    })
    assert.deepEqual(got.list[0], {
      id,
      calendarIds: { [work]: true },
      title: 'Team catchup',
      start: '2023-02-10T18:00:00',
      timeZone: 'America/New_York',
      useDefaultAlerts: false,
      alerts: {
        '7519a951-1e6f-4a6c-b08b-20dd2e5a89cd': {
          '@type': 'Alert',
          action: 'display',
          // relativeTo "start" is the default, which iCalendar does not keep
          trigger: { '@type': 'OffsetTrigger', offset: '-PT1H' },
        },
      },
    })
    const snooze = await one('CalendarEvent/set', {
      update: {
        [id]: {
          'alerts/7519a951-1e6f-4a6c-b08b-20dd2e5a89cd/acknowledged': '2023-02-10T22:00:29Z',
          'alerts/86b0-318b8291045f': {
            '@type': 'Alert',
            action: 'display',
            trigger: { '@type': 'AbsoluteTrigger', when: '2023-02-10T22:30:00Z' },
            relatedTo: {
              '7519a951-1e6f-4a6c-b08b-20dd2e5a89cd': { '@type': 'Relation', relation: { snooze: true } },
            },
          },
        },
      },
    })
    // alerts are per-user (§5.4): no new sequence
    assert.equal(snooze.updated[id].sequence, undefined)
    const after = (await one('CalendarEvent/get', { ids: [id], properties: ['alerts', 'sequence'] })).list[0]
    assert.equal(after.alerts['7519a951-1e6f-4a6c-b08b-20dd2e5a89cd'].acknowledged, '2023-02-10T22:00:29Z')
    assert.equal(after.alerts['86b0-318b8291045f'].trigger.when, '2023-02-10T22:30:00Z')
    assert.deepEqual(after.alerts['86b0-318b8291045f'].relatedTo['7519a951-1e6f-4a6c-b08b-20dd2e5a89cd'].relation, {
      snooze: true,
    })
  })

  it('patches recurrence overrides (§5.9.1, Figures 1-6)', async () => {
    const tom = 'dG9tQGZvb2Jhci5xlLmNvbQ'
    const zoe = 'em9lQGZvb2GFtcGxlLmNvbQ'
    const r = await one('CalendarEvent/set', {
      create: {
        fb: {
          calendarIds: { [work]: true },
          title: 'FooBar team meeting',
          start: '2025-01-08T09:00:00',
          timeZone: 'Europe/London',
          duration: 'PT1H',
          recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'weekly' },
          organizerCalendarAddress: 'mailto:6489-4f14@itip.example.com',
          participants: {
            [tom]: {
              '@type': 'Participant',
              name: 'Tom',
              email: 'tom@foobar.example.com',
              calendarAddress: 'mailto:tom@foobar.example.com',
              participationStatus: 'accepted',
            },
            [zoe]: {
              '@type': 'Participant',
              name: 'Zoe',
              email: 'zoe@foobar.example.com',
              calendarAddress: 'mailto:zoe@foobar.example.com',
              participationStatus: 'accepted',
              isOwner: true,
              roles: { chair: true },
            },
          },
          recurrenceOverrides: {
            '2025-03-05T09:00:00': {
              start: '2025-03-05T10:00:00',
              [`participants/${tom}/participationStatus`]: 'declined',
            },
          },
        },
      },
    })
    const id = r.created.fb.id
    // the organizer is elsewhere: not the origin, so the server leaves `updated` alone
    assert.equal(r.created.fb.isOrigin, false)
    assert.equal(r.created.fb.updated, undefined)
    const rid = '2025-03-05T09:00:00'
    const overrides = async () =>
      (await one('CalendarEvent/get', { ids: [id], properties: ['recurrenceOverrides'] })).list[0].recurrenceOverrides
    // Figure 2 → Figure 3
    await one('CalendarEvent/set', {
      update: { [id]: { [`recurrenceOverrides/${rid}/participants~1${zoe}~1participationStatus`]: 'declined' } },
    })
    assert.deepEqual(await overrides(), {
      [rid]: {
        start: '2025-03-05T10:00:00',
        [`participants/${tom}/participationStatus`]: 'declined',
        [`participants/${zoe}/participationStatus`]: 'declined',
      },
    })
    // Figure 4
    await one('CalendarEvent/set', {
      update: { [id]: { [`recurrenceOverrides/${rid}/participants~1${tom}~1participationStatus`]: null } },
    })
    assert.deepEqual(await overrides(), {
      [rid]: { start: '2025-03-05T10:00:00', [`participants/${zoe}/participationStatus`]: 'declined' },
    })
    // Figure 6: Tom removed from that instance
    await one('CalendarEvent/set', {
      update: {
        [id]: {
          [`recurrenceOverrides/${rid}`]: {
            start: '2025-03-05T10:00:00',
            [`participants/${zoe}/participationStatus`]: 'declined',
            [`participants/${tom}`]: null,
          },
        },
      },
    })
    const inst = (await one('CalendarEvent/get', { ids: [instanceId(id, rid)] })).list[0]
    assert.equal(inst.baseEventId, id)
    assert.equal(inst.start, '2025-03-05T10:00:00')
    assert.equal(inst.recurrenceId, rid)
    assert.equal(inst.recurrenceRule, null)
    assert.equal(inst.recurrenceOverrides, null)
    assert.deepEqual(Object.keys(inst.participants), [zoe])
    assert.equal(inst.participants[zoe].participationStatus, 'declined')
  })

  it('updates and removes single occurrences through instance ids (§5.9)', async () => {
    const r = await one('CalendarEvent/set', {
      create: {
        st: {
          calendarIds: { [work]: true },
          title: 'Standup',
          start: '2026-01-05T09:00:00',
          timeZone: 'Europe/Paris',
          duration: 'PT15M',
          recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'daily', count: 5 },
        },
      },
    })
    const id = r.created.st.id
    const second = instanceId(id, '2026-01-06T09:00:00')
    const third = instanceId(id, '2026-01-07T09:00:00')
    const u = await one('CalendarEvent/set', { update: { [second]: { title: 'Planning', duration: 'PT1H' } } })
    assert.ok(second in u.updated)
    const d = await one('CalendarEvent/set', { destroy: [third] })
    assert.deepEqual(d.destroyed, [third])
    const base = (await one('CalendarEvent/get', { ids: [id], properties: ['recurrenceOverrides', 'sequence'] }))
      .list[0]
    assert.deepEqual(base.recurrenceOverrides, {
      '2026-01-06T09:00:00': { title: 'Planning', duration: 'PT1H' },
      '2026-01-07T09:00:00': { excluded: true },
    })
    assert.equal(base.sequence, 2)
    const got = await one('CalendarEvent/get', { ids: [second, third, instanceId(id, 'x')] })
    assert.equal(got.list[0].title, 'Planning')
    assert.deepEqual(got.notFound, [third, instanceId(id, 'x')])
    const bad = await one('CalendarEvent/set', { update: { [second]: { calendarIds: { [priv]: true } } } })
    assert.equal(bad.notUpdated[second].type, 'invalidProperties')
    const store = await h.groupware.open(A)
    const [o] = await store.getById([id], { data: true })
    const ics = Buffer.from(o?.data as Uint8Array).toString()
    assert.match(ics, /\r\nEXDATE;TZID=Europe\/Paris:20260107T090000\r\n/)
    assert.match(ics, /\r\nRECURRENCE-ID;TZID=Europe\/Paris:20260106T090000\r\n/)
  })

  it('computes utcStart/utcEnd and sets events from them (§5)', async () => {
    const r = await one('CalendarEvent/set', {
      create: {
        u: {
          calendarIds: { [work]: true },
          title: 'UTC',
          utcStart: '2024-07-01T08:00:00Z',
          utcEnd: '2024-07-01T09:30:00Z',
        },
        both: { calendarIds: { [work]: true }, start: '2024-07-01T08:00:00', utcStart: '2024-07-01T08:00:00Z' },
        floating: {
          calendarIds: { [priv]: true },
          title: 'Floating',
          start: '2024-07-01T08:00:00',
          duration: 'P1DT1H',
        },
      },
    })
    // Work's time zone, as §5 utcStart asks
    assert.equal(r.created.u.timeZone, 'Australia/Melbourne')
    assert.equal(r.created.u.start, '2024-07-01T18:00:00')
    assert.equal(r.created.u.duration, 'PT1H30M')
    assert.equal(r.notCreated.both.type, 'invalidProperties')
    const got = await one('CalendarEvent/get', {
      ids: [r.created.u.id, r.created.floating.id],
      properties: ['utcStart', 'utcEnd'],
      timeZone: 'America/New_York',
    })
    assert.deepEqual(got.list[0], {
      id: r.created.u.id,
      utcStart: '2024-07-01T08:00:00Z',
      utcEnd: '2024-07-01T09:30:00Z',
    })
    assert.deepEqual(got.list[1], {
      id: r.created.floating.id,
      utcStart: '2024-07-01T12:00:00Z',
      utcEnd: '2024-07-02T13:00:00Z',
    })
    const bad = await call([
      ['CalendarEvent/get', { accountId: A, ids: [], properties: ['utcStart', 'recurrenceOverrides'] }, 'a'],
      ['CalendarEvent/get', { accountId: A, ids: [], timeZone: 'Nowhere/Land' }, 'b'],
    ])
    assert.deepEqual(
      bad.map((x: Json) => x[1].type),
      ['invalidArguments', 'invalidArguments'],
    )
  })

  it('reduces participants and filters overrides on get (§5.7)', async () => {
    const q = await one('CalendarEvent/query', { filter: { title: 'foobar' } })
    const got = await one('CalendarEvent/get', {
      ids: q.ids,
      reduceParticipants: true,
      recurrenceOverridesAfter: '2025-04-01T00:00:00Z',
      properties: ['participants', 'recurrenceOverrides'],
    })
    assert.deepEqual(Object.keys(got.list[0].participants), ['em9lQGZvb2GFtcGxlLmNvbQ'])
    assert.deepEqual(got.list[0].recurrenceOverrides, {})
    const before = await one('CalendarEvent/get', {
      ids: q.ids,
      recurrenceOverridesBefore: '2025-04-01T00:00:00Z',
      properties: ['recurrenceOverrides'],
    })
    assert.deepEqual(Object.keys(before.list[0].recurrenceOverrides), ['2025-03-05T09:00:00'])
    // the codec keeps VALARM details in nested iCalendar properties; JMAP shows them only when asked for
    const [catchup] = (await one('CalendarEvent/query', { filter: { title: 'catchup' } })).ids
    const plain = await one('CalendarEvent/get', { ids: [catchup] })
    assert.equal(JSON.stringify(plain.list[0]).includes('iCalendar'), false)
    const raw = await one('CalendarEvent/get', { ids: [catchup], properties: ['iCalendar', 'title'] })
    assert.deepEqual(Object.keys(raw.list[0]).toSorted(), ['id', 'title'])
  })

  it('queries with filters, sorts and query changes (§5.11, §5.12)', async () => {
    const ids = async (filter: Json, extra: Json = {}) => (await one('CalendarEvent/query', { filter, ...extra })).ids
    const all = await one('CalendarEvent/query', { calculateTotal: true })
    assert.equal(all.total, 6)
    const [party] = await ids({ title: '"at pete\'s"' })
    assert.ok(party)
    assert.deepEqual(await ids({ participant: 'joe bloggs' }), [party])
    assert.deepEqual(await ids({ owner: 'joe' }), [])
    assert.equal((await ids({ owner: 'zoe' })).length, 1)
    assert.deepEqual(await ids({ uid: '5d5776f6-ff8e-4bfd-ab3e-fe2fe5d4fa91' }), [party])
    assert.equal((await ids({ inCalendar: priv })).length, 1)
    assert.equal((await ids({ text: 'planning' })).length, 1)
    assert.equal((await ids({ operator: 'NOT', conditions: [{ inCalendar: work }] })).length, 1)
    assert.equal((await ids({ operator: 'OR', conditions: [{ title: 'utc' }, { title: 'floating' }] })).length, 2)
    const sorted = await one('CalendarEvent/query', { sort: [{ property: 'start', isAscending: false }] })
    assert.equal(sorted.ids.at(-1), party)
    const byUid = await one('CalendarEvent/query', {
      sort: [{ property: 'uid' }, { property: 'created' }],
      limit: 2,
      position: 1,
    })
    assert.equal(byUid.ids.length, 2)
    // the default order is by start: the party is first
    const anchored = await one('CalendarEvent/query', { anchor: party, anchorOffset: 1, limit: 1 })
    assert.deepEqual([anchored.position, anchored.ids], [1, [sorted.ids.at(-2)]])
    const errs = await call([
      ['CalendarEvent/query', { accountId: A, filter: { colour: 'x' } }, 'a'],
      ['CalendarEvent/query', { accountId: A, filter: { after: 'yesterday' } }, 'b'],
      ['CalendarEvent/query', { accountId: A, sort: [{ property: 'title' }] }, 'c'],
      ['CalendarEvent/query', { accountId: A, anchor: 'nope' }, 'd'],
      ['CalendarEvent/query', { accountId: A, expandRecurrences: true, filter: { after: '2026-01-01T00:00:00' } }, 'e'],
      [
        'CalendarEvent/query',
        {
          accountId: A,
          expandRecurrences: true,
          filter: { after: '2020-01-01T00:00:00', before: '2026-01-01T00:00:00' },
        },
        'f',
      ],
      ['CalendarEvent/query', { accountId: A, filter: { operator: 'XOR', conditions: [] } }, 'g'],
      ['CalendarEvent/query', { accountId: A, filter: { operator: 'AND', conditions: 'x' } }, 'h'],
      ['CalendarEvent/query', { accountId: A, sort: 'x' }, 'i'],
      ['CalendarEvent/query', { accountId: A, filter: { title: 1 } }, 'j'],
    ])
    assert.deepEqual(
      errs.map((e: Json) => e[1].type),
      [
        'unsupportedFilter',
        'invalidArguments',
        'unsupportedSort',
        'anchorNotFound',
        'invalidArguments',
        'expandDurationTooLarge',
        'unsupportedFilter',
        'invalidArguments',
        'invalidArguments',
        'invalidArguments',
      ],
    )
    const q0 = await one('CalendarEvent/query', { filter: { inCalendar: work } })
    await one('CalendarEvent/set', { update: { [party]: { title: "Party at Pete's place" } } })
    const qc = await one('CalendarEvent/queryChanges', { sinceQueryState: q0.queryState, filter: { inCalendar: work } })
    assert.deepEqual(qc.removed, [party])
    assert.deepEqual(
      qc.added.map((a: Json) => a.id),
      [party],
    )
    const [tooMany, badState, expanded] = await call([
      ['CalendarEvent/queryChanges', { accountId: A, sinceQueryState: q0.queryState, maxChanges: 1 }, 'a'],
      ['CalendarEvent/queryChanges', { accountId: A, sinceQueryState: '5' }, 'b'],
      ['CalendarEvent/queryChanges', { accountId: A, sinceQueryState: q0.queryState, expandRecurrences: true }, 'c'],
    ])
    assert.equal(tooMany[1].type, 'tooManyChanges')
    assert.equal(badState[1].type, 'cannotCalculateChanges')
    assert.equal(expanded[1].type, 'cannotCalculateChanges')
  })

  it('expands recurrences, with overrides and exclusions (§5.11)', async () => {
    const r = await one('CalendarEvent/query', {
      expandRecurrences: true,
      timeZone: 'Europe/Paris',
      filter: { after: '2026-01-01T00:00:00', before: '2026-02-01T00:00:00', title: 'planning' },
    })
    assert.equal(r.canCalculateChanges, false)
    // Standup: daily ×5 from 5 January, the 6th renamed Planning, the 7th excluded
    const q = await one('CalendarEvent/query', {
      expandRecurrences: true,
      timeZone: 'Europe/Paris',
      filter: { after: '2026-01-01T00:00:00', before: '2026-02-01T00:00:00', inCalendar: work },
    })
    const got = await one('CalendarEvent/get', {
      ids: q.ids,
      properties: ['title', 'start', 'recurrenceId', 'utcStart'],
    })
    const standup = got.list.filter((e: Json) => ['Standup', 'Planning'].includes(e.title))
    assert.deepEqual(
      standup.map((e: Json) => [e.start, e.title, e.utcStart]),
      [
        ['2026-01-05T09:00:00', 'Standup', '2026-01-05T08:00:00Z'],
        ['2026-01-06T09:00:00', 'Planning', '2026-01-06T08:00:00Z'],
        ['2026-01-08T09:00:00', 'Standup', '2026-01-08T08:00:00Z'],
        ['2026-01-09T09:00:00', 'Standup', '2026-01-09T08:00:00Z'],
      ],
    )
    assert.deepEqual(r.ids, [standup[1].id])
    // a text condition must hold for the same instance (§5.11.1)
    assert.deepEqual(
      (
        await one('CalendarEvent/query', {
          expandRecurrences: true,
          filter: { after: '2026-01-08T00:00:00', before: '2026-02-01T00:00:00', title: 'planning' },
        })
      ).ids,
      [],
    )
  })

  it('filters recurring events by time range through the expander (§5.11.1)', async () => {
    const ids = async (after: string, before: string) =>
      (await one('CalendarEvent/query', { timeZone: 'Europe/London', filter: { after, before, title: 'foobar' } })).ids
    // weekly on Wednesdays from 8 January 2025, no end
    assert.equal((await ids('2027-06-01T00:00:00', '2027-06-03T00:00:00')).length, 1)
    assert.equal((await ids('2027-06-03T00:00:00', '2027-06-09T00:00:00')).length, 0)
    assert.equal((await ids('2024-01-01T00:00:00', '2025-01-08T00:00:00')).length, 0)
    // the 5 March 2025 instance moved to 10:00
    assert.equal((await ids('2025-03-05T09:00:00', '2025-03-05T10:00:00')).length, 0)
    assert.equal((await ids('2025-03-05T10:00:00', '2025-03-05T10:30:00')).length, 1)
  })

  it('writes an added instance as RDATE and an override as RECURRENCE-ID', async () => {
    const r = await one('CalendarEvent/set', {
      create: {
        wk: {
          calendarIds: { [work]: true },
          uid: 'weekly-c16',
          title: 'Weekly',
          start: '2026-02-02T12:00:00',
          timeZone: 'Etc/UTC',
          duration: 'PT1H',
          recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'weekly', count: 3 },
          recurrenceOverrides: {
            '2026-02-04T12:00:00': {},
            '2026-02-09T12:00:00': { title: 'Moved', start: '2026-02-09T15:00:00' },
          },
        },
      },
    })
    const id = r.created.wk.id
    const store = await h.groupware.open(A)
    const [o] = await store.getById([id], { data: true })
    const ics = Buffer.from(o?.data as Uint8Array).toString()
    assert.match(ics, /\r\nRDATE[^\r]*:20260204T120000Z?\r\n/)
    assert.match(ics, /\r\nRECURRENCE-ID[^\r]*:20260209T120000Z?\r\n/)
    const q = await one('CalendarEvent/query', {
      expandRecurrences: true,
      filter: { after: '2026-02-01T00:00:00', before: '2026-03-01T00:00:00', uid: 'weekly-c16' },
    })
    const got = await one('CalendarEvent/get', { ids: q.ids, properties: ['start', 'title'] })
    assert.deepEqual(
      got.list.map((e: Json) => [e.start, e.title]),
      [
        ['2026-02-02T12:00:00', 'Weekly'],
        ['2026-02-04T12:00:00', 'Weekly'],
        ['2026-02-09T15:00:00', 'Moved'],
        ['2026-02-16T12:00:00', 'Weekly'],
      ],
    )
    // removing the added instance drops it; removing a rule instance excludes it (§5.9)
    const d = await one('CalendarEvent/set', {
      destroy: [instanceId(id, '2026-02-04T12:00:00'), instanceId(id, '2026-02-16T12:00:00')],
    })
    assert.equal(d.destroyed.length, 2)
    const base = (await one('CalendarEvent/get', { ids: [id], properties: ['recurrenceOverrides'] })).list[0]
    assert.deepEqual(base.recurrenceOverrides, {
      '2026-02-09T12:00:00': { title: 'Moved', start: '2026-02-09T15:00:00' },
      '2026-02-16T12:00:00': { excluded: true },
    })
    await one('CalendarEvent/set', { destroy: [id] })
  })

  it('answers cannotCalculateOccurrences past the instance limit (§5.11)', async () => {
    const r = await one('CalendarEvent/set', {
      create: {
        m: {
          calendarIds: { [work]: true },
          title: 'Every minute',
          start: '2026-01-01T00:00:00',
          timeZone: 'Etc/UTC',
          recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'minutely', count: 50_000 },
        },
        forever: {
          calendarIds: { [work]: true },
          start: '2026-01-01T00:00:00',
          timeZone: 'Etc/UTC',
          recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'minutely' },
        },
      },
    })
    // the index refuses more instances than it holds: the rule is the invalid property
    assert.deepEqual(r.notCreated.forever.properties, ['recurrenceRule'])
    const [e] = await call([
      [
        'CalendarEvent/query',
        {
          accountId: A,
          expandRecurrences: true,
          filter: { after: '2026-01-01T00:00:00', before: '2026-03-01T00:00:00' },
        },
        'x',
      ],
    ])
    assert.equal(e[1].type, 'cannotCalculateOccurrences')
    await one('CalendarEvent/set', { destroy: [r.created.m.id] })
  })

  it('reads events CalDAV wrote and follows /changes (§5.8)', async () => {
    const state = (await one('CalendarEvent/get', { ids: [] })).state
    const store = await h.groupware.open(A)
    const ics = new TextEncoder().encode(
      crlf(
        'BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//t//t//EN\nBEGIN:VEVENT\nUID:dav-ev-1\nDTSTAMP:20260101T000000Z\nDTSTART:20260301T100000Z\nDURATION:PT1H\nSUMMARY:From CalDAV\nEND:VEVENT\nEND:VCALENDAR\n',
      ),
    )
    const parsed = groupwareParser.parseObject('calendar', ics, 'dav-ev-1.ics', { window: indexWindow(Date.now()) })
    const put = await store.put(priv as CollectionId, 'dav-ev-1.ics', ics, parsed, {
      precondition: { type: 'absent' },
      contentType: 'text/calendar',
      origin: CALDAV,
    })
    const ch = await one('CalendarEvent/changes', { sinceState: state })
    assert.deepEqual(ch.created, [put.id])
    const ev = (await one('CalendarEvent/get', { ids: [put.id] })).list[0]
    assert.equal(ev.title, 'From CalDAV')
    assert.equal(ev.start, '2026-03-01T10:00:00')
    assert.equal(ev.timeZone, 'Etc/UTC')
    // a move keeps the id
    const mv = await one('CalendarEvent/set', { update: { [put.id]: { calendarIds: { [work]: true } } } })
    assert.ok(put.id in mv.updated)
    const after = await one('CalendarEvent/changes', { sinceState: ch.newState })
    assert.deepEqual(after.updated, [put.id])
    const d = await one('CalendarEvent/set', { destroy: [put.id, 'nope'] })
    assert.deepEqual(d.destroyed, [put.id])
    assert.equal(d.notDestroyed.nope.type, 'notFound')
    const gone = await one('CalendarEvent/changes', { sinceState: state })
    assert.deepEqual([gone.created, gone.destroyed], [[], []])
  })

  it('refuses bad events (§5.9)', async () => {
    const r = await one('CalendarEvent/set', {
      create: {
        noStart: { calendarIds: { [work]: true }, title: 'x' },
        method: { calendarIds: { [work]: true }, start: '2026-01-01T00:00:00', method: 'request' },
        twoCals: { calendarIds: { [work]: true, [priv]: true }, start: '2026-01-01T00:00:00' },
        noCal: { start: '2026-01-01T00:00:00' },
        old: { calendarIds: { [work]: true }, start: '1800-01-01T00:00:00' },
        types: {
          calendarIds: { [work]: true },
          start: '2026-01-01T00:00:00',
          title: 3,
          isDraft: 'yes',
          duration: '-PT1H',
          timeZone: 'Nowhere/Land',
          participants: { p: 'x' },
          recurrenceRule: 'weekly',
          recurrenceOverrides: { '2026-01-02T00:00:00': { calendarIds: {} }, bad: {} },
          '@type': 'Task',
        },
        serverSet: { calendarIds: { [work]: true }, start: '2026-01-01T00:00:00', isOrigin: true },
        badEnd: { calendarIds: { [work]: true }, start: '2026-01-01T00:00:00', utcEnd: 'tomorrow' },
      },
    })
    for (const k of Object.keys(r.notCreated)) assert.equal(r.notCreated[k].type, 'invalidProperties', k)
    assert.deepEqual(r.notCreated.types.properties.toSorted(), [
      '@type',
      'duration',
      'isDraft',
      'participants',
      'recurrenceOverrides/2026-01-02T00:00:00/calendarIds',
      'recurrenceOverrides/bad',
      'recurrenceRule',
      'timeZone',
      'title',
    ])
    const ok = await one('CalendarEvent/set', {
      create: { d: { calendarIds: { [work]: true }, start: '2026-01-01T00:00:00', isDraft: true } },
    })
    const id = ok.created.d.id
    const u = await one('CalendarEvent/set', {
      update: {
        [id]: { uid: 'other' },
        nope: {},
      },
    })
    assert.equal(u.notUpdated[id].type, 'invalidProperties')
    assert.equal(u.notUpdated.nope.type, 'notFound')
    await one('CalendarEvent/set', { update: { [id]: { isDraft: false } } })
    const back = await one('CalendarEvent/set', { update: { [id]: { isDraft: true } } })
    assert.deepEqual(back.notUpdated[id].type, 'invalidProperties')
    const m = await one('CalendarEvent/set', { update: { [id]: { method: 'x' } } })
    assert.equal(m.notUpdated[id].type, 'invalidProperties')
    const sid = await one('CalendarEvent/set', { update: { [id]: { id: 'x' } } })
    assert.equal(sid.notUpdated[id].type, 'invalidProperties')
    const occ = await one('CalendarEvent/set', { update: { [instanceId(id, '2026-01-01T00:00:00')]: { title: 'x' } } })
    assert.equal(occ.notUpdated[instanceId(id, '2026-01-01T00:00:00')].type, 'notFound')
    const [copy1, copy2] = await call([
      ['CalendarEvent/copy', { accountId: A, fromAccountId: A, create: {} }, 'a'],
      ['CalendarEvent/copy', { accountId: A, fromAccountId: 'acc-bob', create: {} }, 'b'],
    ])
    assert.equal(copy1[1].type, 'invalidArguments')
    assert.equal(copy2[1].type, 'fromAccountNotFound')
  })

  it('destroys calendars with or without their events (§4.3)', async () => {
    const r = await one('Calendar/set', { destroy: [priv, work, 'nope'] })
    assert.equal(r.notDestroyed[priv].type, 'calendarHasEvent')
    assert.equal(r.notDestroyed[work].type, 'forbidden')
    assert.equal(r.notDestroyed.nope.type, 'notFound')
    const gone = await one('Calendar/set', { destroy: [priv], onDestroyRemoveEvents: true })
    assert.deepEqual(gone.destroyed, [priv])
    assert.equal((await one('CalendarEvent/query', { filter: { title: 'floating' } })).ids.length, 0)
  })

  it('parses iCalendar blobs (§5.13, Figures 18-21)', async () => {
    const up = (await (
      await h.fetch(`/jmap/upload/${A}/`, {
        method: 'POST',
        body: AGENDA,
        headers: { 'content-type': 'text/calendar' },
      })
    ).json()) as Json
    const junk = (await (
      await h.fetch(`/jmap/upload/${A}/`, {
        method: 'POST',
        body: 'not a calendar',
        headers: { 'content-type': 'text/plain' },
      })
    ).json()) as Json
    const r = await one('CalendarEvent/parse', { blobIds: [up.blobId] })
    assert.equal(r.notFound, null)
    assert.equal(r.notParsable, null)
    const [ev] = r.parsed[up.blobId]
    const { locations, ...rest } = ev
    assert.deepEqual(
      Object.values(locations).map((l: Json) => [l['@type'], l.name]),
      [['Location', 'P3, Brisbane Convention Centre']],
    )
    for (const [k, v] of Object.entries({
      '@type': 'Event',
      method: 'publish',
      prodId: '-//IETF//datatracker.ietf.org ical agenda//EN',
      uid: 'ietf-119-16811-jmap',
      sequence: 2,
      updated: '2024-02-09T22:49:26Z',
      start: '2024-03-19T13:00:00',
      duration: 'PT2H',
      timeZone: 'Australia/Brisbane',
      title: 'jmap - JSON Mail Access Protocol',
      description: 'Session II\n\nPlease sign the blue sheets!',
      status: 'confirmed',
    }))
      assert.deepEqual(rest[k], v, k)
    const picked = await one('CalendarEvent/parse', {
      blobIds: [up.blobId],
      properties: ['id', 'calendarIds', 'title', 'nothing'],
    })
    assert.deepEqual(picked.parsed[up.blobId], [
      { id: null, calendarIds: null, title: 'jmap - JSON Mail Access Protocol' },
    ])
    // Figures 20 and 21
    assert.deepEqual((await one('CalendarEvent/parse', { blobIds: ['Gnope'] })).notFound, ['Gnope'])
    const bad = await one('CalendarEvent/parse', { blobIds: [junk.blobId] })
    assert.deepEqual([bad.parsed, bad.notParsable], [null, [junk.blobId]])
  })

  it('offers participant identities read-only (§3)', async () => {
    const got = await one('ParticipantIdentity/get', {})
    assert.equal(got.list.length, 1)
    const same = await one('ParticipantIdentity/changes', { sinceState: got.state })
    assert.deepEqual([same.created, same.updated, same.destroyed], [[], [], []])
    const [old] = await call([['ParticipantIdentity/changes', { accountId: A, sinceState: 'p0' }, 'x']])
    assert.equal(old[1].type, 'cannotCalculateChanges')
    const id = got.list[0].id
    const s = await one('ParticipantIdentity/set', {
      create: { n: { calendarAddress: 'mailto:x@y' } },
      update: { [id]: { name: 'x' } },
      destroy: [id],
      onSuccessSetIsDefault: id,
    })
    assert.equal(s.notCreated.n.type, 'forbidden')
    assert.equal(s.notUpdated[id].type, 'forbidden')
    assert.equal(s.notDestroyed[id].type, 'forbidden')
    assert.deepEqual((await one('ParticipantIdentity/get', { ids: [id, 'nope'], properties: ['name'] })).notFound, [
      'nope',
    ])
  })

  it('keeps calendar event notifications until dismissed (§7)', async () => {
    const account = new JmapAccount(await h.account(), ALICE)
    const empty = await one('CalendarEventNotification/get', {})
    const person = { name: 'Org', email: 'org@x.example', principalId: null, calendarAddress: 'mailto:org@x.example' }
    const n1 = await recordCalendarEventNotification(account, {
      changedBy: person,
      comment: null,
      type: 'created',
      calendarEventId: 'O1',
      event: { '@type': 'Event', title: 'New' },
    })
    const n2 = await recordCalendarEventNotification(account, {
      changedBy: person,
      comment: 'moved',
      type: 'updated',
      calendarEventId: 'O2',
      event: { '@type': 'Event', title: 'Old' },
      eventPatch: { start: '2026-01-01T00:00:00' },
    })
    const got = await one('CalendarEventNotification/get', { ids: [n1, n2] })
    assert.equal(got.list[1].comment, 'moved')
    assert.match(got.list[0].created, /Z$/)
    const q = async (filter: Json, sort?: Json) =>
      (await one('CalendarEventNotification/query', { filter, ...(sort ? { sort } : {}), calculateTotal: true })).ids
    assert.deepEqual(await q({ type: 'updated' }), [n2])
    assert.deepEqual(await q({ calendarEventIds: ['O1'] }), [n1])
    assert.deepEqual(
      await q({ after: '2000-01-01T00:00:00Z', before: '2999-01-01T00:00:00Z' }, [
        { property: 'created', isAscending: true },
      ]).then((x) => x.length),
      2,
    )
    const errs = await call([
      ['CalendarEventNotification/query', { accountId: A, filter: { x: 1 } }, 'a'],
      ['CalendarEventNotification/query', { accountId: A, filter: { after: 'x' } }, 'b'],
      ['CalendarEventNotification/query', { accountId: A, filter: { type: 'x' } }, 'c'],
      ['CalendarEventNotification/query', { accountId: A, filter: { calendarEventIds: [1] } }, 'd'],
      ['CalendarEventNotification/query', { accountId: A, sort: [{ property: 'type' }] }, 'e'],
      ['CalendarEventNotification/query', { accountId: A, sort: 'x' }, 'f'],
      ['CalendarEventNotification/queryChanges', { accountId: A, sinceQueryState: 'x' }, 'g'],
    ])
    assert.deepEqual(
      errs.map((e: Json) => e[1].type),
      [
        'unsupportedFilter',
        'invalidArguments',
        'invalidArguments',
        'invalidArguments',
        'unsupportedSort',
        'invalidArguments',
        'cannotCalculateChanges',
      ],
    )
    const q0 = await one('CalendarEventNotification/query', { position: -1, limit: 1 })
    assert.equal(q0.ids.length, 1)
    const s = await one('CalendarEventNotification/set', {
      create: { x: {} },
      update: { [n1]: { comment: 'x' } },
      destroy: [n1, 'nope'],
    })
    assert.equal(s.notCreated.x.type, 'forbidden')
    assert.equal(s.notUpdated[n1].type, 'forbidden')
    assert.deepEqual(s.destroyed, [n1])
    assert.equal(s.notDestroyed.nope.type, 'notFound')
    const ch = await one('CalendarEventNotification/changes', { sinceState: empty.state })
    assert.deepEqual(ch.created, [n2])
    const qc = await one('CalendarEventNotification/queryChanges', {
      sinceQueryState: q0.queryState,
      calculateTotal: true,
    })
    assert.deepEqual(qc.removed, [n1])
    assert.equal(qc.total, 1)
    const [many] = await call([
      ['CalendarEventNotification/queryChanges', { accountId: A, sinceQueryState: '0', maxChanges: 0 }, 'm'],
    ])
    assert.equal(many[1].type, 'tooManyChanges')
  })

  it('pushes Calendar and CalendarEvent state changes (§5, RFC 8620 §7)', async () => {
    const res = await h.fetch('/jmap/eventsource?types=*&closeafter=state&ping=0')
    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    let text = ''
    await reader.read()
    await one('Calendar/set', { create: { n: { name: 'Pushed' } } })
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      text += new TextDecoder().decode(value)
    }
    const changed = JSON.parse(/^data: (.*)$/m.exec(text)?.[1] as string).changed[A]
    assert.deepEqual(Object.keys(changed).toSorted(), ['Calendar', 'CalendarEvent'])
  })
})

describe('JMAP Calendars switched off', () => {
  it('advertises nothing and offers no methods (jmap.ini [calendars] enabled = false)', async () => {
    const h = await harness({ server: { calendars: false } })
    try {
      const s = (await (await h.fetch('/jmap/session')).json()) as Json
      assert.equal(s.capabilities['urn:ietf:params:jmap:calendars'], undefined)
      assert.equal(s.accounts[A].accountCapabilities['urn:ietf:params:jmap:calendars'], undefined)
      assert.ok(s.capabilities['urn:ietf:params:jmap:contacts'])
      assert.match(
        String(await h.call([['Calendar/get', { accountId: A }, 'c']], { using: USING }).catch(String)),
        /unknownCapability/,
      )
    } finally {
      await h.close()
    }
  })
})

describe('JMAP Calendars without the recurrence expander', () => {
  it('expands only events without a rule', async () => {
    const h = await harness({ server: { expander: undefined } })
    try {
      const one = async (name: string, args: Json) =>
        only(await h.call([[name, { accountId: A, ...args }, 'c']], { using: USING }))
      const [cal] = (await one('Calendar/get', {})).list
      await one('CalendarEvent/set', {
        create: {
          once: { calendarIds: { [cal.id]: true }, title: 'Once', start: '2026-01-10T10:00:00' },
          rule: {
            calendarIds: { [cal.id]: true },
            start: '2026-01-05T10:00:00',
            recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'daily' },
          },
        },
      })
      const filter = { after: '2026-01-01T00:00:00', before: '2026-02-01T00:00:00' }
      const r = await one('CalendarEvent/query', { expandRecurrences: true, filter: { ...filter, title: 'once' } })
      assert.equal(r.ids.length, 1)
      const [e] = await h.call([['CalendarEvent/query', { accountId: A, expandRecurrences: true, filter }, 'x']], {
        using: USING,
      })
      assert.equal(e[1].type, 'cannotCalculateOccurrences')
    } finally {
      await h.close()
    }
  })
})
