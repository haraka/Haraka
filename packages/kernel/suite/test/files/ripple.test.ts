import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { KINDS as ADMIN_KINDS } from '../../src/admin-ui/sharing.ts'
import { jmapRightsOf, levelOfJmap, notificationText, OBJECT_KIND, SHARE_LEVELS } from '../../src/webmail/sharing.ts'

describe('the files share kind in the UI layers', () => {
  it('offers the webmail the three levels, as JMAP FileNodeRights', () => {
    assert.deepEqual(
      SHARE_LEVELS.files.map((l) => [l.id, l.rights]),
      [
        ['read', 'lr'],
        ['write', 'lrwix'],
        ['manage', 'lrwixa'],
      ],
    )
    for (const level of SHARE_LEVELS.files)
      assert.equal(levelOfJmap('files', jmapRightsOf('files', level.rights)).id, level.id)
  })

  it('reads a FileNode share notification', () => {
    assert.equal(OBJECT_KIND.FileNode, 'files')
    const text = notificationText({
      id: 'n1',
      created: '2026-12-21T00:00:00Z',
      changedBy: { name: 'Alice', email: null },
      objectType: 'FileNode',
      objectAccountId: 'a1',
      objectId: 'N1',
      oldRights: null,
      newRights: { mayRead: true },
      name: 'Projects',
    })
    assert.equal(text, 'Alice shared the folder Projects with you (Can view)')
  })

  it('leaves files out of the admin account-wide grants', () => {
    assert.deepEqual([...ADMIN_KINDS], ['mailbox', 'calendar', 'addressbook'])
  })
})
