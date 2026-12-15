import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { type CollectionId, groupwareParser, indexWindow } from '#groupware'
import { JmapAccount, METADATA_ROOT } from '../../../src/jmap/account.ts'
import { GroupwareError, type RecurrenceExpander } from '#groupware'
import { inRange, occurrence } from '../../../src/jmap/calendars/event.ts'
import { Groupware } from '../../../src/jmap/calendars/gw.ts'
import { migrateMetadataContacts } from '../../../src/jmap/contacts.ts'
import { recordCalendarEventNotification } from '../../../src/jmap/calendars/index.ts'
import { MAX_NOTIFICATIONS } from '../../../src/jmap/calendars/notification.ts'
import {
  formatDuration,
  localMs,
  parseDuration,
  span,
  utcToZoned,
  zonedToUtc,
} from '../../../src/jmap/calendars/time.ts'
import { ALICE, type Harness, harness, type Json, only } from '../support.ts'

const A = ALICE.accountId
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars', 'urn:ietf:params:jmap:contacts']
const crlf = (s: string) => new TextEncoder().encode(s.replace(/\n/g, '\r\n'))

describe('calendar time helpers', () => {
  it('reads and writes durations', () => {
    assert.deepEqual(parseDuration('P1W2DT3H4M5S'), { negative: false, days: 9, seconds: 3 * 3600 + 4 * 60 + 5 })
    assert.deepEqual(parseDuration('-PT15M'), { negative: true, days: 0, seconds: 900 })
    for (const bad of ['P', 'PT', '1H', 3, 'P1Y']) assert.equal(parseDuration(bad), null)
    assert.equal(formatDuration(0), 'PT0S')
    assert.equal(formatDuration(-5), 'PT0S')
    assert.equal(formatDuration(86_400_000 + 61_000), 'P1DT1M1S')
    assert.equal(formatDuration(2 * 86_400_000), 'P2D')
  })

  it('converts zoned times, gaps included', () => {
    assert.ok(Number.isNaN(localMs('soon')))
    assert.equal(zonedToUtc('2026-03-08T02:30:00', 'America/New_York'), Date.parse('2026-03-08T07:30:00Z'))
    // an unknown zone reads the time as UTC
    assert.equal(zonedToUtc('2026-01-01T00:00:00', 'Nowhere/Land'), Date.parse('2026-01-01T00:00:00Z'))
    assert.equal(utcToZoned(Date.parse('2026-07-01T00:00:00Z'), 'Australia/Sydney'), '2026-07-01T10:00:00')
    assert.equal(utcToZoned(Date.parse('2026-07-01T00:00:00Z'), 'Nowhere/Land'), '2026-07-01T00:00:00')
    // a nominal day across the end of DST is 25 hours
    const s = span('2026-10-24T12:00:00', 'Europe/London', 'P1D')
    assert.equal(s.end - s.start, 25 * 3_600_000)
    assert.equal(span('2026-01-01T00:00:00', 'Etc/UTC', 'bad').end, Date.parse('2026-01-01T00:00:00Z'))
    assert.equal(span('2026-01-01T00:00:00', 'Etc/UTC', undefined).end, Date.parse('2026-01-01T00:00:00Z'))
  })

  it('matches recurring events by their known instances without the expander', () => {
    const e = {
      start: '2026-01-05T09:00:00',
      timeZone: 'Etc/UTC',
      duration: 'PT1H',
      recurrenceRule: { frequency: 'weekly' },
      recurrenceOverrides: {
        '2026-03-02T09:00:00': { start: '2026-03-02T15:00:00' },
        '2026-03-09T09:00:00': { excluded: true },
      },
    }
    const at = (from: string, to: string) => ({ start: Date.parse(from), end: Date.parse(to) })
    assert.equal(inRange(e, at('2026-03-02T14:00:00Z', '2026-03-02T16:00:00Z'), 'Etc/UTC', undefined), true)
    // a rule may have instances anywhere after its start
    assert.equal(inRange(e, at('2027-01-01T00:00:00Z', '2027-01-02T00:00:00Z'), 'Etc/UTC', undefined), true)
    assert.equal(inRange(e, at('2025-01-01T00:00:00Z', '2025-01-02T00:00:00Z'), 'Etc/UTC', undefined), false)
    // a patch that does not fit the event is ignored when reading
    // the expander's GW_LIMIT is the method's cannotCalculateOccurrences; other failures pass through
    const failing = (err: Error): RecurrenceExpander => ({
      expand: () => {
        throw err
      },
    })
    const range = at('2027-01-01T00:00:00Z', '2027-01-02T00:00:00Z')
    assert.throws(
      () => inRange(e, range, 'Etc/UTC', failing(new GroupwareError('GW_LIMIT', 'too many'))),
      (err: Error & { type?: string }) => err.type === 'cannotCalculateOccurrences',
    )
    assert.throws(() => inRange(e, range, 'Etc/UTC', failing(new Error('broken'))), /broken/)
    const odd = occurrence(
      { ...e, recurrenceOverrides: { '2026-01-12T09:00:00': { 'nope/x': 1 } } },
      '2026-01-12T09:00:00',
    )
    assert.equal(odd?.start, '2026-01-12T09:00:00')
  })
})

describe('JMAP Calendars edge cases', () => {
  let h: Harness
  const one = async (name: string, args: Json) =>
    only(await h.call([[name, { accountId: A, ...args }, 'c']], { using: USING }))
  before(async () => {
    h = await harness({ server: { limits: { maxObjectsInGet: 3 } } })
  })
  after(() => h.close())

  it('shows a resource of several stand-alone instances as one event each', async () => {
    const store = await h.groupware.open(A)
    const [cal] = await store.collections('calendar')
    const bytes = crlf(
      [
        'BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//t//t//EN',
        'BEGIN:VEVENT\nUID:inst\nDTSTAMP:20260101T000000Z\nRECURRENCE-ID:20260105T090000Z\nDTSTART:20260105T090000Z\nSUMMARY:First\nEND:VEVENT',
        'BEGIN:VEVENT\nUID:inst\nDTSTAMP:20260101T000000Z\nRECURRENCE-ID:20260112T090000Z\nDTSTART:20260112T090000Z\nSUMMARY:Second\nEND:VEVENT',
        'END:VCALENDAR\n',
      ].join('\n'),
    )
    const parsed = groupwareParser.parseObject('calendar', bytes, 'inst.ics', { window: indexWindow(Date.now()) })
    await store.put((cal as { id: CollectionId }).id, 'inst.ics', bytes, parsed, {
      precondition: { type: 'absent' },
      contentType: 'text/calendar',
      origin: { via: 'caldav', session: null, principal: null },
    })
    const all = await one('CalendarEvent/get', { ids: null })
    assert.deepEqual(all.list.map((e: Json) => e.title).toSorted(), ['First', 'Second'])
    const second = all.list.find((e: Json) => e.title === 'Second')
    assert.match(second.id, /^X/)
    assert.equal(second.recurrenceId, '2026-01-12T09:00:00')
    const u = await one('CalendarEvent/set', { update: { [second.id]: { title: 'Second!' } } })
    assert.ok(second.id in u.updated)
    const d = await one('CalendarEvent/set', { destroy: [second.id] })
    assert.deepEqual(d.destroyed, [second.id])
    const left = await one('CalendarEvent/get', { ids: null })
    assert.deepEqual(
      left.list.map((e: Json) => e.title),
      ['First'],
    )
    // the remaining instance now has the object id
    assert.match(left.list[0].id, /^O/)
  })

  it('refuses /get of everything past maxObjectsInGet, and unknown calendars and books', async () => {
    const cal = (await one('Calendar/get', { ids: ['nope'] })).notFound
    assert.deepEqual(cal, ['nope'])
    assert.deepEqual((await one('AddressBook/get', { ids: ['nope'] })).notFound, ['nope'])
    const [def] = (await one('Calendar/get', {})).list
    await one('CalendarEvent/set', {
      create: Object.fromEntries(
        [1, 2, 3].map((n) => [`e${n}`, { calendarIds: { [def.id]: true }, start: `2026-02-0${n}T10:00:00` }]),
      ),
    })
    const [r] = await h.call([['CalendarEvent/get', { accountId: A }, 'g']], { using: USING })
    assert.equal(r[1].type, 'requestTooLarge')
    const [ids] = await h.call([['CalendarEvent/get', { accountId: A, ids: ['a', 'b', 'c', 'd'] }, 'g']], {
      using: USING,
    })
    assert.equal(ids[1].type, 'requestTooLarge')
  })

  it('creates an unsubscribed address book', async () => {
    const r = await one('AddressBook/set', { create: { b: { name: 'Hidden', isSubscribed: false } } })
    assert.equal(r.created.b.isSubscribed, false)
  })

  it('answers accountNotFound when copying into another account', async () => {
    for (const m of ['CalendarEvent/copy', 'ContactCard/copy']) {
      const [r] = await h.call([[m, { accountId: 'acc-bob', fromAccountId: A, create: {} }, 'c']], { using: USING })
      assert.equal(r[1].type, 'accountNotFound', m)
    }
  })

  it('logs and skips a metadata card the store refuses', async () => {
    const store = await h.account()
    // two cards with one uid in one book: CardDAV (RFC 6352 §6.3.2.1) allows only one
    const card = (id: string) => ({
      name: `${METADATA_ROOT}/contactcard/${id}`,
      value: new Uint8Array(
        Buffer.from(
          JSON.stringify({ id, createdAt: 1, updatedAt: 1, at: Date.now(), uid: 'dupe', addressBookIds: {} }),
        ),
      ),
    })
    await store.setMetadata(null, [card('c1'), card('c2')])
    const warned: string[] = []
    const g = new Groupware({
      service: h.groupware,
      parser: groupwareParser,
      log: { warn: (m: string) => warned.push(m) } as never,
    })
    assert.equal(await migrateMetadataContacts(new JmapAccount(store, ALICE), await h.groupware.open(A), g), 1)
    assert.match(warned[0] as string, /card c2 .* not moved/)
  })

  it('sorts notifications by creation time', async () => {
    let t = Date.parse('2026-01-01T00:00:00Z')
    const account = new JmapAccount(await h.account(), ALICE, () => t)
    const person = { name: 'x', email: null, principalId: null, calendarAddress: null }
    const make = () =>
      recordCalendarEventNotification(account, {
        changedBy: person,
        comment: null,
        type: 'destroyed',
        calendarEventId: 'O',
        event: {},
      })
    const first = await make()
    t += 60_000
    const second = await make()
    assert.deepEqual((await one('CalendarEventNotification/query', {})).ids, [second, first])
    assert.deepEqual(
      (await one('CalendarEventNotification/query', { sort: [{ property: 'created', isAscending: true }] })).ids,
      [first, second],
    )
  })

  it('keeps the newest MAX_NOTIFICATIONS notifications, so senders cannot grow the account without bound', async () => {
    let t = Date.parse('2026-02-01T00:00:00Z')
    const account = new JmapAccount(await h.account(), ALICE, () => t)
    const person = { name: 'x', email: null, principalId: null, calendarAddress: null }
    const made: string[] = []
    const already = (await one('CalendarEventNotification/query', { calculateTotal: true })).total
    for (let i = already; i <= MAX_NOTIFICATIONS; i++) {
      t += 1000
      made.push(
        await recordCalendarEventNotification(account, {
          changedBy: person,
          comment: null,
          type: 'created',
          calendarEventId: 'O',
          event: {},
        }),
      )
    }
    const q = await one('CalendarEventNotification/query', { calculateTotal: true })
    assert.equal(q.total, MAX_NOTIFICATIONS)
    assert.equal(q.ids[0], made.at(-1))
  })
})
