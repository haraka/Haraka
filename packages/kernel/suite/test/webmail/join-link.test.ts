import assert from 'node:assert/strict'
import { test } from 'node:test'
import { joinCall, joinLink } from '../../src/webmail/cal/join.ts'
import type { CalendarEvent } from '../../src/webmail/cal/types.ts'

type Joinable = Pick<CalendarEvent, 'virtualLocations' | 'locations' | 'description'>
const event = (e: Joinable): Joinable => e
const at = (name: string) => ({ l1: { name } })
const TEAMS = 'https://teams.microsoft.com/meet/2740594877618767?p=AVJX2qVQQIovssbJyv'
const TEAMS_BODY = `Microsoft Teams meeting\nJoin: ${TEAMS}\nMeeting ID: 274 059 487 761 87\nPasscode: Xy`

test('a meeting link in the description is the event’s join link', () => {
  assert.equal(joinLink(event({ locations: at('Microsoft Teams Meeting'), description: TEAMS_BODY })), TEAMS)
  assert.deepEqual(joinCall(event({ description: TEAMS_BODY })), { href: TEAMS, label: 'Join Microsoft Teams meeting' })
})

test('a meeting link in the location is found, with the provider’s name', () => {
  const cases: [string, string][] = [
    ['https://zoom.us/j/123', 'Join Zoom meeting'],
    ['https://meet.google.com/abc-defg-hij', 'Join Google Meet'],
    ['https://acme.webex.com/meet/alice', 'Join Webex meeting'],
    ['https://meet.jit.si/Room', 'Join Jitsi meeting'],
  ]
  for (const [href, label] of cases) {
    assert.deepEqual(joinCall(event({ locations: at(`Call: ${href}.`) })), { href, label })
  }
})

test('the call comes from virtualLocations, then the location, then the description', () => {
  const virtual = { video: { uri: 'https://mail.test/book/ev/h/a.b.c' } }
  const loc = at('https://zoom.us/j/1')
  const description = 'https://meet.google.com/abc-defg-hij'
  assert.equal(
    joinLink(event({ virtualLocations: virtual, locations: loc, description })),
    'https://mail.test/book/ev/h/a.b.c',
  )
  assert.equal(joinLink(event({ locations: loc, description })), 'https://zoom.us/j/1')
  assert.equal(joinLink(event({ description })), description)
  assert.equal(
    joinLink(event({ virtualLocations: { a: { uri: 'mailto:a@b.test' } }, locations: loc })),
    'https://zoom.us/j/1',
  )
})

test('a call carried by virtualLocations keeps its link whatever the text says', () => {
  const virtual = { v: { uri: 'https://meet.example/alice' } }
  assert.deepEqual(joinCall(event({ virtualLocations: virtual, description: TEAMS_BODY })), {
    href: 'https://meet.example/alice',
    label: 'Join video call',
  })
  const booking = { video: { uri: 'https://mail.test/book/ev/h/a.b.c' } }
  assert.deepEqual(joinCall(event({ virtualLocations: booking })), {
    href: 'https://mail.test/book/ev/h/a.b.c',
    label: 'Join video call',
  })
})

test('only a known provider’s address in the text is a join link', () => {
  for (const text of [
    'https://teams.microsoft.com.evil.example/meet/1',
    'https://teams.microsoft.com@evil.example/',
    'https://evil.example/?next=https://zoom.us/j/1',
    'https://example.com/agenda',
    'Microsoft Teams Meeting',
    'zoom.us/j/1',
    'javascript:alert(1)',
    'ftp://zoom.us/j/1',
  ]) {
    assert.equal(joinLink(event({ locations: at(text), description: text })), null, text)
  }
})

test('the first provider address wins, and a plain link before it is skipped', () => {
  const description = 'Agenda https://docs.example/a then https://zoom.us/j/1 or https://meet.google.com/abc-defg-hij'
  assert.equal(joinLink(event({ description })), 'https://zoom.us/j/1')
})

test('no event, no location, no description: no link', () => {
  assert.equal(joinLink({}), null)
  assert.equal(joinLink(event({ locations: null, description: undefined })), null)
  assert.equal(joinLink(event({ locations: { a: {} }, description: '' })), null)
})
