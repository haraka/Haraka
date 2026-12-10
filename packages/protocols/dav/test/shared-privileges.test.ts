import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { PRESETS } from '@haraka/core'
import { type DavPrivilege, sharedPrivileges } from '@haraka/dav'

const short = (list: readonly DavPrivilege[]) => list.map((p) => p.replace(/^\{[^}]*\}/, '')).sort()

describe('sharedPrivileges', () => {
  it('gives a read-only sharee read and per-user properties on a calendar', () => {
    assert.deepEqual(short(sharedPrivileges('calendar', PRESETS.calendar.read)), [
      'read',
      'read-current-user-privilege-set',
      'read-free-busy',
      'write-properties',
    ])
  })

  it('gives a read-write sharee the write aggregate, and a holder of a the ACL privileges', () => {
    assert.deepEqual(short(sharedPrivileges('addressbook', PRESETS.addressbook.write)), [
      'bind',
      'read',
      'read-current-user-privilege-set',
      'unbind',
      'write',
      'write-content',
      'write-properties',
    ])
    assert.ok(short(sharedPrivileges('calendar', 'lra')).includes('share'))
    assert.ok(short(sharedPrivileges('calendar', 'lra')).includes('write-acl'))
  })

  it('maps objects, homes and the scheduling boxes', () => {
    assert.deepEqual(short(sharedPrivileges('calendar-object', 'lrw')), [
      'read',
      'read-current-user-privilege-set',
      'write',
      'write-content',
      'write-properties',
    ])
    assert.deepEqual(short(sharedPrivileges('address-object', 'lr')), ['read', 'read-current-user-privilege-set'])
    assert.deepEqual(short(sharedPrivileges('calendar-home', 'lrk')), [
      'bind',
      'read',
      'read-current-user-privilege-set',
      'unbind',
    ])
    assert.deepEqual(short(sharedPrivileges('addressbook-home', '')), [])
    assert.deepEqual(short(sharedPrivileges('schedule-outbox', 'lr1')), [
      'read',
      'read-current-user-privilege-set',
      'schedule-send-freebusy',
      'schedule-send-reply',
    ])
    assert.ok(short(sharedPrivileges('schedule-outbox', 'lriw1')).includes('schedule-send'))
    assert.deepEqual(short(sharedPrivileges('schedule-inbox', 'lrte')), [
      'read',
      'read-current-user-privilege-set',
      'schedule-deliver',
      'schedule-deliver-invite',
      'schedule-deliver-reply',
      'schedule-query-freebusy',
      'unbind',
    ])
  })

  it('keeps what every authenticated principal holds', () => {
    assert.deepEqual(short(sharedPrivileges('principal', '')), ['read', 'read-current-user-privilege-set'])
    assert.deepEqual(short(sharedPrivileges('calendar', '')), [])
  })
})
