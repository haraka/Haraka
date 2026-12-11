import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { JCal } from 'haraka-suite/groupware'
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
