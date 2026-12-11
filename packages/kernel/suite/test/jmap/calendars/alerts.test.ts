import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import { toLocal } from '../../../src/jmap/calendars/time.ts'
import { ALICE, type Harness, harness, type Json, only } from '../support.ts'

const A = ALICE.accountId
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars']

describe('CalendarAlert push (draft-35 §6.4)', () => {
  let h: Harness
  const one = async (name: string, args: Json) =>
    only(await h.call([[name, { accountId: A, ...args }, 'c']], { using: USING }))
  before(async () => {
    h = await harness()
  })
  after(() => h.close())

  it('pushes alerts of subscribed calendars when they trigger, skipping drafts and acknowledged ones', async () => {
    const res = await h.fetch('/jmap/eventsource?types=CalendarAlert&closeafter=no&ping=0')
    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    const got: Json[] = []
    let buf = ''
    let ready = false
    const pump = (async () => {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        ready = true
        buf += new TextDecoder().decode(value)
        for (let at = buf.indexOf('\n\n'); at >= 0; at = buf.indexOf('\n\n')) {
          const block = buf.slice(0, at)
          buf = buf.slice(at + 2)
          const event = /^event: (.*)$/m.exec(block)?.[1]
          const data = /^data: (.*)$/m.exec(block)?.[1]
          if (event && data) got.push({ event, data: JSON.parse(data) })
        }
      }
    })()
    // the stream's first bytes follow the alert watch: alerts from now on fire
    await waitFor(() => ready, 'the alert watch')
    const [cal] = (await one('Calendar/get', {})).list
    const hidden = (await one('Calendar/set', { create: { h: { name: 'Hidden', isSubscribed: false } } })).created.h.id
    const soon = new Date(Date.now() + 1500).toISOString().replace(/\.\d+Z$/, 'Z')
    const absolute = (extra: Json = {}) => ({
      a1: { '@type': 'Alert', action: 'display', trigger: { '@type': 'AbsoluteTrigger', when: soon }, ...extra },
    })
    // whole seconds: at least a second ahead, so the trigger is after the events are written
    const start = toLocal(Date.now() + 3_600_000 + 3000)
    const r = await one('CalendarEvent/set', {
      create: {
        due: { calendarIds: { [cal.id]: true }, uid: 'alert-due', start, timeZone: 'Etc/UTC', alerts: absolute() },
        offset: {
          calendarIds: { [cal.id]: true },
          uid: 'alert-offset',
          start,
          timeZone: 'Etc/UTC',
          alerts: { o1: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT1H' } } },
        },
        draft: { calendarIds: { [cal.id]: true }, start, timeZone: 'Etc/UTC', isDraft: true, alerts: absolute() },
        acked: {
          calendarIds: { [cal.id]: true },
          start,
          timeZone: 'Etc/UTC',
          alerts: absolute({ acknowledged: soon }),
        },
        hidden: { calendarIds: { [hidden]: true }, start, timeZone: 'Etc/UTC', alerts: absolute() },
      },
    })
    assert.equal(Object.keys(r.created).length, 5)
    await waitFor(() => got.length >= 2, 'two calendarAlerts')
    // the skipped ones are due at the same time as the first: they would arrive with it
    await new Promise((r) => setTimeout(r, 300))
    assert.deepEqual(
      got.map((g) => g.event),
      ['calendarAlert', 'calendarAlert'],
    )
    const byUid = Object.fromEntries(got.map((g) => [g.data.uid, g.data]))
    assert.deepEqual(byUid['alert-due'], {
      '@type': 'CalendarAlert',
      accountId: A,
      calendarEventId: r.created.due.id,
      uid: 'alert-due',
      recurrenceId: null,
      alertId: 'a1',
    })
    assert.equal(byUid['alert-offset'].alertId, 'o1')
    await reader.cancel()
    await pump
  })
})
