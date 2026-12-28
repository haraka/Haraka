import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  canAddHere,
  fileErrorText,
  fileQuota,
  folderFilter,
  kindOf,
  quotaLevel,
  rightsFor,
  safeText,
  shareRoots,
  sortComparators,
  splitName,
  truncate,
  validateName,
} from '../../src/webmail/files.ts'
import type { FileNode, FileNodeCapability, FileNodeRights, Quota } from '../../src/webmail/jmap/types.ts'

const limits = { maxSizeFileNodeName: 20, forbiddenNameChars: '<>:"\\|?*' }
const ALL: FileNodeRights = {
  mayRead: true,
  mayAddChildren: true,
  mayRename: true,
  mayDelete: true,
  mayModifyContent: true,
  mayShare: true,
}
const VIEW: FileNodeRights = {
  ...ALL,
  mayAddChildren: false,
  mayRename: false,
  mayDelete: false,
  mayModifyContent: false,
  mayShare: false,
}

describe('validateName', () => {
  test('trims and normalises an NFD name to NFC', () => {
    assert.deepEqual(validateName('  Cafe\u0301.txt ', limits), { ok: true, name: 'Caf\u00e9.txt' })
  })

  test('refuses empty, ".", "..", a slash, forbidden characters and control characters', () => {
    const why = (name: string) => {
      const r = validateName(name, limits)
      return r.ok ? null : r.reason
    }
    assert.match(why('   ') ?? '', /empty/i)
    assert.match(why('..') ?? '', /cannot be used/i)
    assert.match(why('.') ?? '', /cannot be used/i)
    assert.match(why('a/b') ?? '', /“\/”/)
    assert.match(why('a:b') ?? '', /“:”/)
    assert.match(why('a\u0007b') ?? '', /control/i)
    assert.match(why('a\u007fb') ?? '', /control/i)
    assert.match(why('a\u0085b') ?? '', /control/i)
  })

  test('refuses a trailing dot or space as the server does', () => {
    const r = validateName('report.', limits)
    assert.equal(r.ok, false)
    assert.match(r.ok ? '' : r.reason, /end with a dot/i)
    assert.equal(validateName('report. ', limits).ok, false)
    assert.equal(validateName('.hidden', limits).ok, true)
  })

  test('counts UTF-8 octets against maxSizeFileNodeName', () => {
    assert.equal(validateName('a'.repeat(20), limits).ok, true)
    assert.equal(validateName('a'.repeat(21), limits).ok, false)
    assert.equal(validateName('é'.repeat(10), limits).ok, true)
    assert.equal(validateName('é'.repeat(11), limits).ok, false)
  })

  test('refuses a lone surrogate and works without a forbidden-character list', () => {
    assert.equal(validateName('a\ud800b', limits).ok, false)
    assert.equal(validateName('a:b', { maxSizeFileNodeName: 20, forbiddenNameChars: null }).ok, true)
  })
})

test('splitName handles dotfiles, several dots and no extension', () => {
  assert.deepEqual(splitName('report.pdf'), { stem: 'report', ext: '.pdf' })
  assert.deepEqual(splitName('a.tar.gz'), { stem: 'a.tar', ext: '.gz' })
  assert.deepEqual(splitName('.profile'), { stem: '.profile', ext: '' })
  assert.deepEqual(splitName('Makefile'), { stem: 'Makefile', ext: '' })
})

describe('safeText', () => {
  test('shows bidi overrides, zero-width and control characters as visible markers', () => {
    assert.equal(safeText('invoice\u202Efdp.exe'), 'invoice‹U+202E›fdp.exe')
    assert.equal(safeText('a\u200Bb'), 'a‹U+200B›b')
    assert.equal(safeText('a\u0001b'), 'a‹U+0001›b')
    assert.equal(safeText('a\u2029b'), 'a‹U+2029›b')
    assert.equal(safeText('a\ud800b'), 'a‹U+D800›b')
  })

  test('leaves ordinary text, accents and emoji alone', () => {
    assert.equal(safeText('Café 🎉.txt'), 'Café 🎉.txt')
  })
})

test('truncate cuts after safeText with an ellipsis', () => {
  assert.equal(truncate('short', 10), 'short')
  assert.equal(truncate('abcdefghij', 5), 'abcd…')
  assert.equal(truncate('😀'.repeat(6), 4), '😀😀😀…')
})

describe('kindOf', () => {
  test('maps by extension first, then media type, and never throws', () => {
    assert.equal(kindOf('a.pdf', 'application/octet-stream').label, 'PDF document')
    assert.equal(kindOf('a.PNG', null).label, 'Image')
    assert.equal(kindOf('a.zip', null).label, 'Archive')
    assert.equal(kindOf('notes.txt', null).label, 'Text')
    assert.equal(kindOf('x', 'image/webp').label, 'Image')
    assert.equal(kindOf('x', 'text/markdown').label, 'Text')
    assert.equal(kindOf('x', 'audio/mpeg').label, 'Audio')
    assert.equal(kindOf('x', 'video/mp4').label, 'Video')
    assert.equal(kindOf('x', 'application/pdf').label, 'PDF document')
    assert.equal(kindOf('x', 'nonsense').label, 'File')
    assert.equal(kindOf('x', null).label, 'File')
  })
  test('a folder has its own kind', () => {
    assert.deepEqual(kindOf('Projects', null, true), { label: 'Folder', icon: 'folder' })
  })
})

describe('rightsFor and canAddHere', () => {
  const dir = (myRights: FileNodeRights | null): FileNode => ({
    id: 'd',
    '@type': 'Directory',
    parentId: null,
    name: 'd',
    myRights,
  })
  const file: FileNode = { id: 'f', '@type': 'File', parentId: 'd', name: 'f' }

  test("a directory has its own rights; a file takes its folder's", () => {
    assert.equal(rightsFor(dir(VIEW), ALL), VIEW)
    assert.equal(rightsFor(file, VIEW), VIEW)
  })

  test("a top-level file is the owner's; a path-only directory can only be opened", () => {
    assert.deepEqual(rightsFor({ ...file, parentId: null }, null), ALL)
    const pathOnly = rightsFor(dir({ ...VIEW, mayRead: false }), ALL)
    assert.equal(pathOnly.mayRead, false)
    assert.equal(rightsFor(dir(null), ALL).mayRead, false)
  })

  test('canAddHere: mayAddChildren in a folder, mayCreateTopLevelFileNode at the root, nothing elsewhere', () => {
    const cap = { mayCreateTopLevelFileNode: false } as FileNodeCapability
    const root = { kind: 'folder', id: null } as const
    const inside = { kind: 'folder', id: 'd' } as const
    assert.equal(canAddHere(inside, ALL, cap), true)
    assert.equal(canAddHere(inside, VIEW, cap), false)
    assert.equal(canAddHere(inside, null, { mayCreateTopLevelFileNode: true } as FileNodeCapability), false)
    assert.equal(canAddHere(root, null, cap), false)
    assert.equal(canAddHere(root, null, { mayCreateTopLevelFileNode: true } as FileNodeCapability), true)
    assert.equal(canAddHere({ kind: 'trash' }, ALL, cap), false)
    assert.equal(canAddHere({ kind: 'shared' }, ALL, cap), false)
  })
})

describe('fileErrorText', () => {
  const ctx = { name: 'a\u202Eb.txt' }
  test('one plain sentence per SetError type, naming the file with safeText', () => {
    const t = (type: string, extra: object = {}) => fileErrorText({ type, ...extra }, ctx)
    assert.match(t('alreadyExists'), /“a‹U\+202E›b\.txt” already exists here/)
    assert.match(t('forbidden'), /not allowed/i)
    assert.match(t('overQuota'), /Not enough storage for “a‹U\+202E›b\.txt”/)
    assert.match(t('tooLarge'), /too large/i)
    assert.match(t('invalidProperties', { properties: ['name'], description: 'bad' }), /cannot be used as a name/i)
    assert.match(t('invalidProperties', { properties: ['parentId'] }), /cannot go there/i)
    assert.match(t('invalidProperties', { description: 'weird' }), /weird/)
    assert.match(t('nodeHasChildren'), /not empty/i)
    assert.match(t('blobNotFound'), /upload .* again/i)
    assert.match(t('notFound'), /no longer exists/i)
    assert.match(t('willDestroy'), /no longer exists/i)
    assert.match(t('serverUnavailable'), /busy/i)
    assert.match(t('network'), /Cannot reach the server/)
    assert.equal(t('weird', { description: 'It broke' }), 'It broke')
    assert.equal(t('weird'), 'weird')
  })
  test('without a name it still reads', () => {
    assert.match(fileErrorText({ type: 'alreadyExists' }, {}), /^An item with that name already exists here/)
  })
})

describe('fileQuota', () => {
  const q = (over: Partial<Quota>): Quota => ({
    id: 'q',
    resourceType: 'octets',
    used: 10,
    hardLimit: 100,
    scope: 'account',
    name: 'x',
    types: ['FileNode'],
    ...over,
  })
  test('picks the octets quota that covers FileNode, the one with least room', () => {
    assert.deepEqual(fileQuota([q({ id: 'a' }), q({ id: 'b', used: 95 })]), { used: 95, limit: 100, shared: false })
  })
  test('is shared when the same pool covers Email', () => {
    assert.deepEqual(fileQuota([q({ types: ['Email', 'FileNode'] })]), { used: 10, limit: 100, shared: true })
  })
  test('ignores counts and mail-only quotas; null without one', () => {
    assert.equal(fileQuota([q({ resourceType: 'count' }), q({ types: ['Email'] })]), null)
    assert.equal(fileQuota([]), null)
  })
})

describe('list queries', () => {
  test('My files is the top level without the Trash; a folder is its children; Trash its own children', () => {
    assert.deepEqual(folderFilter({ kind: 'folder', id: null }, 'T1', ''), {
      operator: 'AND',
      conditions: [{ isTopLevel: true }, { operator: 'NOT', conditions: [{ role: 'trash' }] }],
    })
    assert.deepEqual(folderFilter({ kind: 'folder', id: 'F' }, 'T1', ''), { parentId: 'F' })
    assert.deepEqual(folderFilter({ kind: 'trash' }, 'T1', ''), { parentId: 'T1' })
    assert.equal(folderFilter({ kind: 'trash' }, null, ''), null)
    assert.deepEqual(folderFilter({ kind: 'folder', id: 'F' }, 'T1', ' re '), {
      operator: 'AND',
      conditions: [{ parentId: 'F' }, { nameMatch: '*re*' }],
    })
  })

  test('folders sort first for every sort and direction', () => {
    for (const sort of ['name', 'modified', 'size', 'kind', 'created'] as const)
      for (const ascending of [true, false]) {
        const c = sortComparators(sort, ascending, true)
        assert.deepEqual(c[0], { property: 'nodeType' })
        assert.equal(c.at(-1)?.property === 'name' || c.length === 2, true)
      }
  })

  test('sort maps to the draft properties; unicode collation only when the server lists it', () => {
    assert.deepEqual(sortComparators('name', false, true), [
      { property: 'nodeType' },
      { property: 'name', isAscending: false, collation: 'i;unicode-casemap' },
    ])
    assert.deepEqual(sortComparators('name', true, false), [
      { property: 'nodeType' },
      { property: 'name', isAscending: true },
    ])
    assert.deepEqual(sortComparators('size', true, true), [
      { property: 'nodeType' },
      { property: 'size', isAscending: true },
      { property: 'name', isAscending: true, collation: 'i;unicode-casemap' },
    ])
    assert.equal(sortComparators('kind', true, false)[1]?.property, 'mediaType')
  })
})

describe('shareRoots', () => {
  const dir = (
    id: string,
    name: string,
    parentId: string | null,
    mayRead: boolean,
    role: string | null = null,
  ): FileNode => ({
    id,
    '@type': 'Directory',
    parentId,
    name,
    role,
    myRights: { ...ALL, mayRead },
  })
  test('lists the readable folders whose parent is not readable, by name', () => {
    const roots = shareRoots([
      dir('a', 'Site plans', 'top', true),
      dir('top', 'Bob private', null, false),
      dir('b', 'Inside', 'a', true),
      dir('c', 'Alpha', null, true),
      dir('d', 'Only a path', 'top', false),
      dir('e', 'Orphan', 'unknown', true),
    ])
    assert.deepEqual(
      roots.map((r) => r.name),
      ['Alpha', 'Orphan', 'Site plans'],
    )
  })
  test('the Trash is never a share root', () => {
    assert.deepEqual(shareRoots([dir('t', 'Trash', null, true, 'trash')]), [])
  })
})

test('quotaLevel: ok below 90%, near from 90%, full at the limit; none without a quota', () => {
  assert.equal(quotaLevel(null), 'ok')
  assert.equal(quotaLevel({ used: 5, limit: 0 }), 'ok')
  assert.equal(quotaLevel({ used: 89, limit: 100 }), 'ok')
  assert.equal(quotaLevel({ used: 90, limit: 100 }), 'near')
  assert.equal(quotaLevel({ used: 99, limit: 100 }), 'near')
  assert.equal(quotaLevel({ used: 100, limit: 100 }), 'full')
  assert.equal(quotaLevel({ used: 120, limit: 100 }), 'full')
})
