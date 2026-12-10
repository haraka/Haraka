import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  currentUserPrivileges,
  type DavResourceType,
  type PrivilegeNode,
  parseDavPath,
  resourceType,
  supportedPrivileges,
} from '@haraka/dav'

const typeOf = (path: string): DavResourceType => {
  const p = parseDavPath(path)
  assert.ok(p, path)
  return resourceType(p)
}

const names = (nodes: readonly PrivilegeNode[]): unknown[] =>
  nodes.map((n) => (n.children.length ? [n.privilege, names(n.children)] : n.privilege))

describe('resourceType', () => {
  it('names every resource of the layout', () => {
    assert.equal(typeOf('/dav/'), 'root')
    assert.equal(typeOf('/dav/principals/'), 'principal-collection')
    assert.equal(typeOf('/dav/principals/a/'), 'principal')
    assert.equal(typeOf('/dav/calendars/a/'), 'calendar-home')
    assert.equal(typeOf('/dav/addressbooks/a/'), 'addressbook-home')
    assert.equal(typeOf('/dav/calendars/a/work/'), 'calendar')
    assert.equal(typeOf('/dav/calendars/a/inbox/'), 'schedule-inbox')
    assert.equal(typeOf('/dav/calendars/a/outbox/'), 'schedule-outbox')
    assert.equal(typeOf('/dav/addressbooks/a/inbox/'), 'addressbook')
    assert.equal(typeOf('/dav/calendars/a/work/e.ics'), 'calendar-object')
    assert.equal(typeOf('/dav/addressbooks/a/default/c.vcf'), 'address-object')
  })
})

describe('currentUserPrivileges', () => {
  it('gives the owner write on collections and objects, bind on homes', () => {
    const cal = currentUserPrivileges('calendar', 'owner')
    for (const p of ['{DAV:}write', '{DAV:}bind', '{urn:ietf:params:xml:ns:caldav}read-free-busy'])
      assert.ok(cal.includes(p as never), p)
    assert.ok(currentUserPrivileges('calendar-home', 'owner').includes('{DAV:}bind'))
    assert.ok(!currentUserPrivileges('calendar-home', 'owner').includes('{DAV:}write-content'))
    assert.ok(currentUserPrivileges('address-object', 'owner').includes('{DAV:}write-content'))
    assert.ok(!currentUserPrivileges('addressbook', 'owner').includes('{urn:ietf:params:xml:ns:caldav}read-free-busy'))
    assert.ok(
      currentUserPrivileges('schedule-outbox', 'owner').includes('{urn:ietf:params:xml:ns:caldav}schedule-send'),
    )
  })

  it('lets other principals read principals and deliver to an inbox, nothing more', () => {
    assert.deepEqual(currentUserPrivileges('principal', 'authenticated'), [
      '{DAV:}read',
      '{DAV:}read-current-user-privilege-set',
    ])
    assert.deepEqual(currentUserPrivileges('schedule-inbox', 'authenticated'), [
      '{urn:ietf:params:xml:ns:caldav}schedule-deliver',
      '{urn:ietf:params:xml:ns:caldav}schedule-deliver-invite',
      '{urn:ietf:params:xml:ns:caldav}schedule-deliver-reply',
      '{urn:ietf:params:xml:ns:caldav}schedule-query-freebusy',
    ])
    for (const r of ['calendar', 'calendar-home', 'calendar-object', 'schedule-outbox'] as const)
      assert.deepEqual(currentUserPrivileges(r, 'authenticated'), [])
  })
})

describe('supportedPrivileges', () => {
  it('nests the privileges a calendar supports under their aggregates', () => {
    assert.deepEqual(names(supportedPrivileges('calendar')), [
      ['{DAV:}read', ['{DAV:}read-current-user-privilege-set', '{urn:ietf:params:xml:ns:caldav}read-free-busy']],
      ['{DAV:}write', ['{DAV:}write-properties', '{DAV:}write-content', '{DAV:}bind', '{DAV:}unbind']],
      '{DAV:}read-acl',
      '{DAV:}write-acl',
      '{DAV:}share',
    ])
    const read = supportedPrivileges('calendar')[0]
    assert.equal(read?.children[0]?.abstract, true)
  })

  it('lifts children whose aggregate the resource lacks', () => {
    assert.deepEqual(names(supportedPrivileges('calendar-home')), [
      ['{DAV:}read', ['{DAV:}read-current-user-privilege-set']],
      '{DAV:}write-properties',
      '{DAV:}bind',
      '{DAV:}unbind',
    ])
    assert.deepEqual(names(supportedPrivileges('schedule-outbox')), [
      ['{DAV:}read', ['{DAV:}read-current-user-privilege-set']],
      [
        '{urn:ietf:params:xml:ns:caldav}schedule-send',
        [
          '{urn:ietf:params:xml:ns:caldav}schedule-send-invite',
          '{urn:ietf:params:xml:ns:caldav}schedule-send-reply',
          '{urn:ietf:params:xml:ns:caldav}schedule-send-freebusy',
        ],
      ],
    ])
  })
})
