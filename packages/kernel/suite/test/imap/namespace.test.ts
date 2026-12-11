import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { DEFAULT_NAMESPACES as NS, namespaceResponse, nameOf, placeOf } from '../../src/imap/namespace.ts'

describe('shared namespaces', () => {
  it('places names in the personal, other-users and shared namespaces', () => {
    assert.deepEqual(placeOf('INBOX', '/', NS), { namespace: 'personal', path: 'INBOX' })
    assert.deepEqual(placeOf('Other Users', '/', NS), { namespace: 'other', owner: null, path: '' })
    assert.deepEqual(placeOf('Other Users/bob', '/', NS), { namespace: 'other', owner: 'bob', path: '' })
    assert.deepEqual(placeOf('Other Users/bob/INBOX/Work', '/', NS), {
      namespace: 'other',
      owner: 'bob',
      path: 'INBOX/Work',
    })
    assert.deepEqual(placeOf('Shared Folders/support@example.com/INBOX', '/', NS), {
      namespace: 'shared',
      owner: 'support@example.com',
      path: 'INBOX',
    })
    assert.deepEqual(placeOf('other users/bob', '/', NS), { namespace: 'personal', path: 'other users/bob' })
    assert.deepEqual(placeOf('Other UsersX', '/', NS), { namespace: 'personal', path: 'Other UsersX' })
  })

  it('builds names back', () => {
    for (const name of ['INBOX', 'Other Users', 'Other Users/bob', 'Other Users/bob/INBOX/Work', 'Shared Folders/s/x'])
      assert.equal(nameOf(placeOf(name, '/', NS), '/', NS), name)
    assert.equal(nameOf({ namespace: 'shared', owner: 'team', path: 'A.B' }, '.', NS), 'Shared Folders.team.A.B')
  })

  it('answers NAMESPACE with all three', () => {
    assert.deepEqual(namespaceResponse('/', NS), {
      personal: [{ prefix: '', delimiter: '/' }],
      other: [{ prefix: 'Other Users/', delimiter: '/' }],
      shared: [{ prefix: 'Shared Folders/', delimiter: '/' }],
    })
  })
})
