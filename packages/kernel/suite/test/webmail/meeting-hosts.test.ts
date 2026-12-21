import assert from 'node:assert/strict'
import { test } from 'node:test'
import { meetingProvider } from '../../src/webmail/cal/meeting-hosts.ts'

const label = (url: string) => meetingProvider(url)?.label ?? null

test('a meeting provider is known by the host of an http(s) address', () => {
  const known: [string, string][] = [
    ['https://teams.microsoft.com/meet/2740594877618767?p=AVJX2qVQ', 'Microsoft Teams meeting'],
    ['https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0', 'Microsoft Teams meeting'],
    ['https://teams.live.com/meet/9400', 'Microsoft Teams meeting'],
    ['https://zoom.us/j/123456789?pwd=abc', 'Zoom meeting'],
    ['https://us02web.zoom.us/j/123456789', 'Zoom meeting'],
    ['https://zoom.com/j/1', 'Zoom meeting'],
    ['https://acme.zoom.com/j/1', 'Zoom meeting'],
    ['https://meet.google.com/abc-defg-hij', 'Google Meet'],
    ['https://acme.webex.com/meet/alice', 'Webex meeting'],
    ['https://meet.jit.si/Room', 'Jitsi meeting'],
    ['https://8x8.vc/acme/room', 'Jitsi meeting'],
    ['https://whereby.com/room', 'Whereby meeting'],
    ['https://global.gotomeeting.com/join/123', 'GoTo meeting'],
    ['https://gotomeet.me/alice', 'GoTo meeting'],
    ['http://zoom.us/j/1', 'Zoom meeting'],
  ]
  for (const [url, name] of known) assert.equal(label(url), name, url)
})

test('the host is compared whole: case, ports and paths do not matter, look-alikes never match', () => {
  assert.equal(label('HTTPS://TEAMS.Microsoft.COM/meet/1'), 'Microsoft Teams meeting')
  assert.equal(label('https://teams.microsoft.com:8443/meet/1'), 'Microsoft Teams meeting')
  const lookalikes = [
    'https://teams.microsoft.com.evil.example/meet/1',
    'https://evilteams.microsoft.com.example/',
    'https://evilzoom.us/j/1',
    'https://zoom.us.evil.example/j/1',
    'https://notzoom.us/j/1',
    'https://zoom-us.example/j/1',
    'https://meet.google.com.evil.example/abc',
    'https://google.com/meet.google.com',
    'https://evil.example/?u=https://teams.microsoft.com/meet/1',
    'https://evil.example/teams.microsoft.com',
    'https://evil.example/#teams.microsoft.com',
    'https://microsoft.com/meet/1',
    'https://webex.com.evil.example/',
    'https://meet.jit.si.evil.example/',
    'https://xn--zoom-us-7g4a.example/',
  ]
  for (const url of lookalikes) assert.equal(meetingProvider(url), null, url)
})

test('userinfo cannot make an address look like a provider', () => {
  assert.equal(meetingProvider('https://teams.microsoft.com@evil.example/'), null)
  assert.equal(meetingProvider('https://teams.microsoft.com:pw@evil.example/meet/1'), null)
  assert.equal(meetingProvider('https://zoom.us%2f@evil.example/'), null)
  assert.equal(meetingProvider('https://user:pw@zoom.us/j/1'), null, 'credentials never belong in a meeting link')
})

test('only http and https addresses are meeting links', () => {
  for (const url of [
    'javascript://zoom.us/%0Aalert(1)',
    'ftp://zoom.us/j/1',
    'mailto:a@zoom.us',
    'data:text/html,https://zoom.us/j/1',
    'file://zoom.us/j/1',
    'zoom.us/j/1',
    '//zoom.us/j/1',
    'not a url',
    '',
  ])
    assert.equal(meetingProvider(url), null, url)
})
