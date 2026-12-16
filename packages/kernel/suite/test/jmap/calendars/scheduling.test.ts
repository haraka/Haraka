import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createMemoryKv } from 'haraka/ban'
import { createLogger } from 'haraka/core'
import { createScheduler } from '#dav'
import { groupwareParser, type JCal } from '#groupware'
import { schedulingSender } from '../../../src/jmap/service.ts'
import { davConfig } from '../../dav/support.ts'
import { memoryQueue } from '../../deliver/support/memory-queue.ts'
import { ALICE, type Harness, harness, type Json, only } from '../support.ts'

const A = ALICE.accountId
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars']

/** draft-35 §5.9 sendSchedulingMessages through the scheduling service (here a recorder). */
describe('JMAP Calendars scheduling', () => {
  let h: Harness
  const sent: { before: JCal | null; after: JCal | null; who: string }[] = []
  const one = async (name: string, args: Json) =>
    only(await h.call([[name, { accountId: A, ...args }, 'c']], { using: USING }))
  before(async () => {
    h = await harness({
      server: { schedule: async (p, before, after) => void sent.push({ before, after, who: p.username }) },
    })
  })
  after(() => h.close())

  const party = {
    calendarIds: {} as Record<string, boolean>,
    title: 'Planning',
    start: '2026-03-02T09:00:00',
    duration: 'PT1H',
    timeZone: 'Europe/Berlin',
    participants: {
      a: {
        '@type': 'Participant',
        calendarAddress: `mailto:${ALICE.emails[0]}`,
        roles: { owner: true, attendee: true },
      },
      b: {
        '@type': 'Participant',
        calendarAddress: 'mailto:bob@remote.test',
        roles: { attendee: true },
        expectReply: true,
      },
    },
  }

  it('sends on create, update and destroy when asked, and nothing when not', async () => {
    const calendar = (await one('Calendar/get', {})).list[0].id
    party.calendarIds = { [calendar]: true }
    const created = (await one('CalendarEvent/set', { create: { p: party }, sendSchedulingMessages: true })).created.p
    assert.equal(sent.length, 1)
    assert.equal(sent[0]?.before, null)
    assert.equal(sent[0]?.who, ALICE.username)
    assert.match(JSON.stringify(sent[0]?.after), /bob@remote\.test/)
    await one('CalendarEvent/set', {
      update: { [created.id]: { title: 'Planning (moved)' } },
      sendSchedulingMessages: true,
    })
    assert.equal(sent.length, 2)
    assert.match(JSON.stringify(sent[1]?.before), /"Planning"/)
    assert.match(JSON.stringify(sent[1]?.after), /Planning \(moved\)/)
    await one('CalendarEvent/set', { update: { [created.id]: { title: 'quiet' } } })
    assert.equal(sent.length, 2)
    await one('CalendarEvent/set', { destroy: [created.id], sendSchedulingMessages: true })
    assert.equal(sent.length, 3)
    assert.equal(sent[2]?.after, null)
  })

  it('records CalendarEventNotifications for applied iTIP messages', async () => {
    const id = await h.jmap.calendarNotification(ALICE, {
      changedBy: {
        name: 'bob',
        email: 'bob@remote.test',
        principalId: null,
        calendarAddress: 'mailto:bob@remote.test',
      },
      comment: null,
      type: 'updated',
      calendarEventId: 'Oxyz',
      event: { title: 'x' },
    })
    const got = await one('CalendarEventNotification/get', { ids: [id] })
    assert.equal(got.list[0].changedBy.email, 'bob@remote.test')
  })
})

describe('JMAP Calendars scheduling through the scheduler', () => {
  const NOW = Date.UTC(2026, 0, 1, 0, 30)
  const queue = memoryQueue()
  const kv = createMemoryKv({ now: () => NOW, monotonic: () => 0 })
  let h: Harness
  const scheduler = createScheduler({
    groupware: () => h.groupware,
    directory: () => undefined,
    queue: () => queue,
    parser: groupwareParser,
    config: () => davConfig(),
    log: createLogger({ sinks: [] }, { scope: 'boot' }),
    me: 'test.example',
    now: () => NOW,
    kv: () => kv,
  })
  const one = async (name: string, args: Json) =>
    only(await h.call([[name, { accountId: A, ...args }, 'c']], { using: USING }))
  before(async () => {
    h = await harness({
      server: {
        schedule: schedulingSender(
          () => scheduler,
          () => NOW,
        ),
      },
    })
  })
  after(async () => {
    kv.close()
    await h.close()
  })

  it('records SCHEDULE-STATUS and cancels only the invitations that went out', async () => {
    // one external invitation left in the hour
    await kv.incr(`imip:external:${A}:${Math.floor(NOW / 3_600_000)}`, 499, 7200)
    const calendar = (await one('Calendar/get', {})).list[0].id
    const attendee = (who: string) => ({ '@type': 'Participant', calendarAddress: `mailto:${who}@remote.test` })
    const created = (
      await one('CalendarEvent/set', {
        create: {
          p: {
            calendarIds: { [calendar]: true },
            title: 'Limited',
            start: '2026-03-02T09:00:00',
            duration: 'PT1H',
            participants: {
              a: { '@type': 'Participant', calendarAddress: `mailto:${ALICE.emails[0]}`, roles: { owner: true } },
              b: attendee('bob'),
              c: attendee('carol'),
            },
          },
        },
        sendSchedulingMessages: true,
      })
    ).created.p
    const invited = (await queue.list({}, { limit: 10 })).items.map((q) => q.rcpts[0]?.address.address)
    assert.equal(invited.length, 1)
    const store = await h.groupware.open(A)
    const [o] = await store.getById([created.id], { data: true })
    const text = Buffer.from(o?.data as Uint8Array).toString()
    assert.match(text, new RegExp(`SCHEDULE-STATUS=1\\.1:mailto:${invited[0]}`))
    assert.match(text, /SCHEDULE-STATUS=5\.3:mailto:/)
    await one('CalendarEvent/set', { destroy: [created.id], sendSchedulingMessages: true })
    const all = (await queue.list({}, { limit: 10 })).items.map((q) => q.rcpts[0]?.address.address)
    assert.deepEqual(all, [invited[0], invited[0]])
  })

  it('answers no copy to store without a scheduler, for an attendee, or when the statuses are already there', async () => {
    const ical = (organizer: string, attendee: string): JCal => [
      'vcalendar',
      [],
      [
        [
          'vevent',
          [
            ['uid', {}, 'text', 'u-none'],
            ['organizer', {}, 'cal-address', `mailto:${organizer}`],
            ['attendee', { partstat: 'ACCEPTED', 'schedule-status': '1.1' }, 'cal-address', `mailto:${attendee}`],
          ],
          [],
        ],
      ],
    ]
    const mine = ical(ALICE.emails[0] as string, 'dave@remote.test')
    const send = schedulingSender(
      () => scheduler,
      () => NOW,
    )
    assert.equal(
      await schedulingSender(
        () => undefined,
        () => NOW,
      )(ALICE, null, mine),
      null,
    )
    assert.equal(await send(ALICE, mine, mine), null)
    const theirs = ical('dave@remote.test', ALICE.emails[0] as string)
    assert.equal(await send(ALICE, null, theirs), null)
  })
})
