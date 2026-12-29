import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { calAddress } from '../../src/dav/scheduling/itip.ts'
import { assertAscii } from './support/ascii.ts'
import { type Bed, IDN, startBed } from './support/bed.ts'
import { bug } from './support/bug.ts'
import { basic } from './support/jmap.ts'

/** Area G (CalDAV/CardDAV) and the calendar-address side of iMIP. */

const ANNA = { username: 'anna', password: 'anna-idn-password-1' }
const BEN = { username: 'ben', password: 'ben-idn-password-1' }

let bed: Bed
const account: Record<string, string> = {}
before(async () => {
  bed = await startBed()
  await bed.operator.raw('PUT', `/directory/domains/${IDN.a}`, { tenant: null, kind: 'local' })
  for (const who of [ANNA, BEN]) {
    const p = await bed.operator.directory.createPrincipal({
      kind: 'individual',
      name: who.username,
      emails: [`${who.username}@${IDN.a}`],
      password: who.password,
    })
    account[who.username] = p.account as string
  }
})
after(async () => {
  await bed.close()
})

const dav = async (who: typeof ANNA, method: string, path: string, body = '', headers: Record<string, string> = {}) => {
  const res = await fetch(`${bed.url}${path}`, {
    method,
    headers: { authorization: basic(who), depth: '1', 'content-type': 'application/xml', ...headers },
    ...(body && { body }),
  })
  return { status: res.status, text: await res.text() }
}

const props = (names: string) =>
  `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop>${names}</d:prop></d:propfind>`

describe('G: CalDAV / WebDAV for an IDN user', () => {
  it('the principal and calendar home paths hold the account id, not the address', async () => {
    const r = await dav(ANNA, 'PROPFIND', '/dav/', props('<d:current-user-principal/>'))
    assert.match(r.text, new RegExp(`/dav/principals/${account.anna}/`))
    assert.doesNotMatch(r.text, /xn--/)
    assertAscii(r.text)
  })

  it('calendar-user-address-set lists the A-label address', async () => {
    const r = await dav(ANNA, 'PROPFIND', `/dav/principals/${account.anna}/`, props('<c:calendar-user-address-set/>'))
    assert.match(r.text, new RegExp(`mailto:anna@${IDN.a}`))
  })

  bug(
    'IDN-DAV-2',
    'calendar-user-address-set does not list the U-label form of the address (iTIP clients match ATTENDEE against it)',
    async () => {
      const r = await dav(ANNA, 'PROPFIND', `/dav/principals/${account.anna}/`, props('<c:calendar-user-address-set/>'))
      assert.match(r.text, new RegExp(`mailto:anna@${IDN.u}`))
    },
  )

  it('basic auth with the A-label address reaches the same principal', async () => {
    const r = await dav(
      { username: `anna@${IDN.a}`, password: ANNA.password },
      'PROPFIND',
      '/dav/',
      props('<d:current-user-principal/>'),
    )
    assert.equal(r.status, 207)
  })

  bug('IDN-AUTH-1', 'basic auth to /dav/ with the U-label address fails', async () => {
    const r = await dav(
      { username: `anna@${IDN.u}`, password: ANNA.password },
      'PROPFIND',
      '/dav/',
      props('<d:current-user-principal/>'),
    )
    assert.equal(r.status, 207)
  })
})

describe('G: iTIP calendar addresses', () => {
  const forms = {
    'the U-label': `mailto:anna@${IDN.u}`,
    'the upper-case U-label': `MAILTO:ANNA@${IDN.upper.toUpperCase()}`,
    'the NFD U-label': `mailto:anna@${IDN.nfd}`,
  }

  it('lower-cases an A-label address', () => {
    assert.equal(calAddress(`MAILTO:Anna@${IDN.a.toUpperCase()}`), `mailto:anna@${IDN.a}`)
  })

  for (const [label, form] of Object.entries(forms)) {
    bug(
      'IDN-DAV-2',
      `calAddress(${label}) is not the A-label address, so an invitation written that way never matches the attendee or the organizer`,
      () => {
        assert.equal(calAddress(form), `mailto:anna@${IDN.a}`)
      },
    )
  }

  const invite = (attendee: string) =>
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//idn//EN',
      'BEGIN:VEVENT',
      `UID:idn-${Math.random().toString(36).slice(2)}@suite.test`,
      'DTSTAMP:20261201T100000Z',
      'DTSTART:20270105T100000Z',
      'DTEND:20270105T110000Z',
      'SUMMARY:Planning',
      `ORGANIZER;CN=Ben:mailto:ben@${IDN.a}`,
      `ATTENDEE;CN=Anna;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:${attendee}`,
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n')

  async function invited(attendee: string): Promise<boolean> {
    const put = await dav(
      BEN,
      'PUT',
      `/dav/calendars/${account.ben}/default/${Math.random().toString(36).slice(2)}.ics`,
      invite(attendee),
      {
        'content-type': 'text/calendar',
      },
    )
    assert.ok(put.status < 300, `PUT ${put.status} ${put.text}`)
    for (let i = 0; i < 20; i++) {
      for (const box of ['inbox', 'default']) {
        const r = await dav(ANNA, 'PROPFIND', `/dav/calendars/${account.anna}/${box}/`, props('<d:getetag/>'))
        if (/\.ics/.test(r.text)) return true
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return false
  }

  it('CalDAV scheduling: an organizer inviting the A-label address reaches the local attendee', async () => {
    assert.equal(await invited(`mailto:anna@${IDN.a}`), true)
  })

  bug(
    'IDN-DAV-2',
    'CalDAV scheduling: an organizer inviting the U-label address of a local user does not reach the attendee',
    async () => {
      // a second attendee form on a fresh user, so the first test's delivery does not count
      const fresh = { username: 'carla', password: 'carla-idn-password-1' }
      const p = await bed.operator.directory.createPrincipal({
        kind: 'individual',
        name: 'carla',
        emails: [`carla@${IDN.a}`],
        password: fresh.password,
      })
      const put = await dav(
        BEN,
        'PUT',
        `/dav/calendars/${account.ben}/default/u-form.ics`,
        invite(`mailto:carla@${IDN.u}`),
        { 'content-type': 'text/calendar' },
      )
      assert.ok(put.status < 300)
      await new Promise((resolve) => setTimeout(resolve, 1500))
      let found = false
      for (const box of ['inbox', 'default']) {
        const r = await dav(fresh, 'PROPFIND', `/dav/calendars/${p.account}/${box}/`, props('<d:getetag/>'))
        found ||= /\.ics/.test(r.text)
      }
      assert.ok(found, 'nothing reached the attendee')
    },
  )
})
