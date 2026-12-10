import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { CollectionId, ObjectId } from '@haraka/groupware'
import {
  etagOf,
  GroupwareError,
  groupwareServiceRef,
  imipServiceRef,
  indexWindow,
  isExclusion,
  JMAP_CALENDARS_CAPABILITIES,
  JMAP_CALENDARS_METHODS,
  UidConflictError,
} from '@haraka/groupware'
import { HarakaError } from '@haraka/core'
import { mailtoAddress } from '../src/codec/jscal-in.ts'

const bytes = (s: string) => new TextEncoder().encode(s)

describe('etagOf', () => {
  it('is equal for equal bytes and differs otherwise', () => {
    const card = 'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Ann\r\nEND:VCARD\r\n'
    assert.equal(etagOf(bytes(card)), etagOf(bytes(card)))
    assert.notEqual(etagOf(bytes(card)), etagOf(bytes(card.replace('Ann', 'Bob'))))
  })

  it('is 22 base64url characters, so it needs no escaping inside the quotes of an ETag header', () => {
    assert.match(etagOf(bytes('')), /^[A-Za-z0-9_-]{22}$/)
    assert.equal(etagOf(bytes('')), '47DEQpj8HBSa-_TImW-5JC')
  })
})

describe('errors', () => {
  it('carries a code, the data reason and the temporary flag', () => {
    const err = new GroupwareError('GW_INVALID_DATA', 'two UIDs', { reason: 'uid' })
    assert.ok(err instanceof HarakaError)
    assert.equal(err.code, 'GW_INVALID_DATA')
    assert.equal(err.reason, 'uid')
    assert.equal(err.temporary, false)
    assert.equal(err.name, 'GroupwareError')
    const down = new GroupwareError('GW_UNAVAILABLE', 'store down', { temporary: true })
    assert.equal(down.reason, null)
    assert.equal(down.temporary, true)
  })

  it('names the resource that holds a conflicting UID', () => {
    const existing = { collection: 'c1' as CollectionId, name: 'a.ics', id: 'o1' as ObjectId }
    const err = new UidConflictError('uid-1', existing)
    assert.ok(err instanceof GroupwareError)
    assert.equal(err.code, 'GW_UID_CONFLICT')
    assert.equal(err.name, 'UidConflictError')
    assert.deepEqual(err.existing, existing)
    assert.match(err.message, /uid-1.*a\.ics/)
  })
})

describe('isExclusion', () => {
  it('is true only for exactly { excluded: true }', () => {
    assert.equal(isExclusion({ excluded: true }), true)
    assert.equal(isExclusion({ excluded: true, title: 'x' }), false)
    assert.equal(isExclusion({ excluded: false }), false)
    assert.equal(isExclusion({}), false)
  })
})

describe('indexWindow', () => {
  it('spans two years either side by default', () => {
    const now = Date.UTC(2026, 10, 30)
    const w = indexWindow(now)
    assert.equal(new Date(w.start).toISOString().slice(0, 10), '2024-11-30')
    assert.equal(new Date(w.end).toISOString().slice(0, 10), '2028-11-30')
  })

  it('takes other widths', () => {
    const w = indexWindow(0, 0, 1)
    assert.equal(w.start, 0)
    assert.equal(w.end, Date.UTC(1971, 0, 1))
  })
})

describe('JMAP Calendars surface', () => {
  it('maps every method to one of the draft-35 capabilities', () => {
    const caps = new Set<string>(Object.values(JMAP_CALENDARS_CAPABILITIES))
    for (const [method, cap] of Object.entries(JMAP_CALENDARS_METHODS)) assert.ok(caps.has(cap), method)
    assert.equal(JMAP_CALENDARS_METHODS['CalendarEvent/parse'], 'urn:ietf:params:jmap:calendars:parse')
    assert.equal(JMAP_CALENDARS_METHODS['Principal/getAvailability'], 'urn:ietf:params:jmap:principals:availability')
  })
})

describe('service refs', () => {
  it('have distinct root-scoped ids', () => {
    assert.equal(groupwareServiceRef.id, 'groupware.service')
    assert.equal(imipServiceRef.id, 'groupware.imip')
    assert.equal(groupwareServiceRef.scope, 'root')
  })
})

describe('mailtoAddress', () => {
  it('takes one RFC 5321 mailbox, percent-decoded', () => {
    assert.equal(mailtoAddress('mailto:a@example.com'), 'a@example.com')
    assert.equal(mailtoAddress('MAILTO:%22a%20b%22@example.com'), '"a b"@example.com')
    for (const uri of [
      'mailto:a@b..example',
      'mailto:a.@example.com',
      'mailto:a@-x.example',
      'mailto:%3Ca@x.example%3E',
    ])
      assert.equal(mailtoAddress(uri), null, uri)
    assert.equal(mailtoAddress('mailto:a@x.example?subject=x'), null)
    assert.equal(mailtoAddress('mailto:%E0%A4%A'), null)
  })
})
