import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  diff,
  eventProps,
  formOf,
  newForm,
  VIDEO_PROPERTY,
  type VideoOffer,
  videoOffered,
  videoOn,
  withoutVideoLine,
} from '../../src/webmail/cal/event-form.ts'
import { joinLink } from '../../src/webmail/cal/join.ts'
import { localMs as L } from '../../src/webmail/cal/time.ts'
import type { CalendarEvent } from '../../src/webmail/cal/types.ts'
import type { JmapClient } from '../../src/webmail/jmap/client.ts'
import { CAPABILITY } from '../../src/webmail/jmap/types.ts'
import { CalendarModel } from '../../src/webmail/state/calendar.ts'

const offer: VideoOffer = { available: true, own: ['Me@x.test'] }
const blank = () => newForm(L('2026-12-01T09:00'), { calendarId: 'C1', zone: 'Europe/Berlin' })

test('a new event has a video call by default when someone besides its organizer is invited', () => {
  const alone = blank()
  assert.equal(videoOn(alone, offer), false)
  assert.equal(videoOn({ ...alone, participants: 'me@x.test' }, offer), false, 'the organizer is no invitee')
  assert.equal(videoOn({ ...alone, participants: 'Me <ME@x.test>, bob@x.test' }, offer), true)
  assert.equal(videoOn({ ...alone, participants: 'bob@x.test' }, { ...offer, own: [] }), true)
})

test('the default flips with the invitees until the user touches the checkbox', () => {
  const invited = { ...blank(), participants: 'bob@x.test' }
  assert.equal(videoOn(invited, offer), true)
  assert.equal(videoOn({ ...invited, participants: '' }, offer), false)
  assert.equal(videoOn({ ...invited, video: false }, offer), false)
  assert.equal(videoOn({ ...invited, video: false, participants: 'bob@x.test, carol@x.test' }, offer), false)
  assert.equal(videoOn({ ...blank(), video: true }, offer), true)
})

test('there is no default and no checkbox without a provider or when the domain switched video calls off', () => {
  const off: VideoOffer = { available: false, own: [] }
  const invited = { ...blank(), participants: 'bob@x.test' }
  assert.equal(videoOffered(invited, off, false), false)
  assert.equal(videoOn(invited, off), false)
  assert.ok(!(VIDEO_PROPERTY in eventProps(invited, undefined, off)))
  // an event that has a call keeps its checkbox, so the user can drop it
  assert.equal(videoOffered(invited, off, true), true)
})

test('the checkbox is hidden for all-day and repeating events', () => {
  const invited = { ...blank(), participants: 'bob@x.test' }
  assert.equal(videoOffered(invited, offer, false), true)
  assert.equal(videoOffered({ ...invited, allDay: true }, offer, false), false)
  assert.equal(videoOffered({ ...invited, repeat: { ...invited.repeat, preset: 'weekly' } }, offer, false), false)
  const weekly = eventProps({ ...invited, repeat: { ...invited.repeat, preset: 'weekly' } }, undefined, offer)
  assert.ok(!(VIDEO_PROPERTY in weekly))
})

test('a new event asks for exactly what the checkbox shows', () => {
  const invited = { ...blank(), participants: 'bob@x.test' }
  assert.equal(eventProps(invited, undefined, offer)[VIDEO_PROPERTY], true)
  assert.equal(eventProps({ ...invited, video: false }, undefined, offer)[VIDEO_PROPERTY], false)
  assert.equal(eventProps(blank(), undefined, offer)[VIDEO_PROPERTY], false)
  assert.equal(eventProps({ ...blank(), video: true }, undefined, offer)[VIDEO_PROPERTY], true)
  assert.ok(!(VIDEO_PROPERTY in eventProps(invited)), 'no offer, no request')
})

const stored = (extra: Partial<CalendarEvent> = {}): CalendarEvent => ({
  id: 'E1',
  calendarIds: { C1: true },
  title: 'Planning',
  start: '2026-12-01T09:00:00',
  timeZone: 'Europe/Berlin',
  duration: 'PT1H',
  description: 'Agenda\n\nVideo call: https://mail.test/book/ev/h/a.b.c',
  virtualLocations: { video: { uri: 'https://mail.test/book/ev/h/a.b.c' } },
  participants: { p1: { email: 'bob@x.test', calendarAddress: 'mailto:bob@x.test' } },
  [VIDEO_PROPERTY]: true,
  ...extra,
})

test('an event that has a call shows it ticked, and unticking it is the only change', () => {
  const e = stored()
  const f = formOf(e, 'Europe/Berlin')
  assert.equal(f.video, true)
  assert.deepEqual(diff(e, eventProps(f, e, offer)), {})
  assert.deepEqual(diff(e, eventProps({ ...f, video: false }, e, offer)), { [VIDEO_PROPERTY]: false })
  assert.equal(formOf(stored({ [VIDEO_PROPERTY]: undefined }), 'Europe/Berlin').video, false)
})

test('an event without a call does not ask for one when the form is saved unchanged', () => {
  const e = stored({ [VIDEO_PROPERTY]: undefined, virtualLocations: undefined })
  assert.deepEqual(diff(e, eventProps(formOf(e, 'Europe/Berlin'), e, offer)), {})
})

test('a copy of an event drops the line of the original call', () => {
  assert.equal(withoutVideoLine('Agenda\n\nVideo call: https://mail.test/book/ev/h/a.b.c'), 'Agenda')
  assert.equal(withoutVideoLine('Video call: https://mail.test/book/ev/h/a.b.c\n\nAgenda'), 'Agenda')
  assert.equal(withoutVideoLine('Video call: https://mail.test/book/ev/h/a.b.c'), '')
  assert.equal(withoutVideoLine('Agenda'), 'Agenda')
})

test('the editor and the invitation join the call through the event’s own link', () => {
  assert.equal(joinLink(stored()), 'https://mail.test/book/ev/h/a.b.c')
  assert.equal(
    joinLink({ virtualLocations: { video: { uri: 'https://mail.test/book/ev/j/a.b.c' } } }),
    'https://mail.test/book/ev/j/a.b.c',
  )
})

test('the session decides whether the model offers video calls', () => {
  const model = (cap: unknown) =>
    new CalendarModel({
      hasCapability: () => true,
      session: { capabilities: cap === undefined ? {} : { [CAPABILITY.booking]: cap } },
    } as unknown as JmapClient)
  assert.equal(model({ url: 'u', videoProvider: 'jitsi', videoCalls: true }).videoCalls, true)
  assert.equal(model({ url: 'u', videoProvider: 'jitsi', videoCalls: false }).videoCalls, false)
  // a server from before the switch, or without booking
  assert.equal(model({ url: 'u', videoProvider: 'jitsi' }).videoCalls, false)
  assert.equal(model(undefined).videoCalls, false)
  assert.deepEqual(model({ videoCalls: true }).videoOffer, { available: true, own: [] })
})
