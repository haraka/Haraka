import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { groupwareServiceRef } from 'haraka-suite/groupware'
import type { AccountId } from 'haraka/core'
import { email, sharingServer, type SharingServer } from './sharing-server.ts'

const P = '/dav/principals'
const CAL = '/dav/calendars'
const NS = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"'

const freeBusyReq = (organizer: string, attendee: string) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//test//EN',
    'METHOD:REQUEST',
    'BEGIN:VFREEBUSY',
    'UID:fb-sec-1',
    'DTSTAMP:20260101T000000Z',
    'DTSTART:20260301T000000Z',
    'DTEND:20260302T000000Z',
    `ORGANIZER:mailto:${organizer}`,
    `ATTENDEE:mailto:${attendee}`,
    'END:VFREEBUSY',
    'END:VCALENDAR',
    '',
  ].join('\r\n')

const invite = (organizer: string, attendee: string) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//test//EN',
    'BEGIN:VEVENT',
    'UID:cross-tenant-1',
    'DTSTAMP:20260101T000000Z',
    'DTSTART:20260302T090000Z',
    'DTEND:20260302T100000Z',
    'SUMMARY:Cross-tenant injection',
    'SEQUENCE:0',
    `ORGANIZER:mailto:${organizer}`,
    `ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${attendee}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n')

describe('DAV cross-tenant isolation and security hardening', () => {
  let x: SharingServer

  before(async () => {
    x = await sharingServer()
  })

  after(() => x?.stop())

  it('refuses PROPFIND on another tenant principal (no cross-tenant email/name disclosure)', async () => {
    // alice is in tenant t1; dave is in tenant t2
    const res = await x.dav(
      'alice',
      'PROPFIND',
      `${P}/dave/`,
      `<d:propfind ${NS}><d:prop><d:displayname/><c:calendar-user-address-set/></d:prop></d:propfind>`,
      { depth: '0' },
    )
    assert.equal(res.status, 404)

    // Same-tenant principal lookup still works for attendee/delegate resolution
    const sameTenant = await x.dav(
      'alice',
      'PROPFIND',
      `${P}/bob/`,
      `<d:propfind ${NS}><d:prop><d:displayname/><c:calendar-user-address-set/></d:prop></d:propfind>`,
      { depth: '0' },
    )
    assert.equal(sameTenant.status, 207)
  })

  it('does not leak cross-tenant account existence via CalDAV outbox VFREEBUSY (3.7 vs 3.8 oracle)', async () => {
    const existingOtherTenant = await x.dav(
      'alice',
      'POST',
      `${CAL}/alice/outbox/`,
      freeBusyReq(email('alice'), email('dave')),
      { 'content-type': 'text/calendar' },
    )
    assert.equal(existingOtherTenant.status, 200)
    const bodyExisting = await existingOtherTenant.text()

    const missingOtherTenant = await x.dav(
      'alice',
      'POST',
      `${CAL}/alice/outbox/`,
      freeBusyReq(email('alice'), 'nobody@t2.example'),
      { 'content-type': 'text/calendar' },
    )
    assert.equal(missingOtherTenant.status, 200)
    const bodyMissing = await missingOtherTenant.text()

    // Both must return 3.7 (indistinguishable), never 3.8 for an existing cross-tenant user
    assert.match(bodyExisting, /3\.7;/)
    assert.doesNotMatch(bodyExisting, /3\.8;/)
    assert.match(bodyMissing, /3\.7;/)
  })

  it('does not directly inject calendar events into another tenant via local iTIP bypass', async () => {
    const put = await x.dav('alice', 'PUT', `${CAL}/alice/default/xtenant.ics`, invite(email('alice'), email('dave')), {
      'content-type': 'text/calendar',
    })
    assert.equal(put.status, 201)

    // dave (tenant t2) must NOT have the event directly injected into his calendar by alice (tenant t1)
    const gw = x.s.server.services.get(groupwareServiceRef)
    const daveStore = await gw.open('dave' as AccountId)
    let found = 0
    for await (const page of daveStore.query({ kind: 'calendar', collections: null, uid: 'cross-tenant-1' }, {}))
      found += page.length
    assert.equal(found, 0, 'cross-tenant user must not have event directly injected into their calendar')
  })

  it('handles malformed percent-encoding in sharing href without 500', async () => {
    const res = await x.dav(
      'alice',
      'POST',
      `${CAL}/alice/default/`,
      `<d:share-resource ${NS}><d:sharee><d:href>/dav/principals/%E0%A4%A/</d:href><d:share-access><d:read/></d:share-access></d:sharee></d:share-resource>`,
    )
    assert.equal(res.status, 403)
  })
})
