import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FilesError } from '#files'
import { SetError } from '../../../src/jmap/errors.ts'
import { asMethod, filesMethodError, filesSetError } from '../../../src/jmap/files/errors.ts'
import { MethodError } from '../../../src/jmap/errors.ts'
import { parseCreate, parseUpdate, parseUtcDate, rightsMap, type Resolution } from '../../../src/jmap/files/props.ts'

const NOW = Date.parse('2026-12-21T12:00:00Z')
const r: Resolution & { defaultSubscribed: boolean } = {
  resolveId: (id) => (id === '#earlier' ? 'F-earlier' : id),
  isLocal: (cid) => cid === 'd',
  now: NOW,
  defaultSubscribed: true,
}

const failing = (run: () => unknown) => {
  try {
    run()
  } catch (err) {
    assert.ok(err instanceof SetError, String(err))
    return err.toJSON()
  }
  assert.fail('expected a SetError')
}
const props = (e: Record<string, unknown>) => [...((e.properties as string[]) ?? [])].toSorted()

describe('parseCreate', () => {
  const file = { '@type': 'File', parentId: null, name: 'a.txt', blobId: 'B1' }

  it('reads a File and a Directory', () => {
    const f = parseCreate({ ...file, mediaType: 'text/plain', executable: true }, r)
    assert.deepEqual([f.type, f.name, f.blobId, f.mediaType, f.executable], ['File', 'a.txt', 'B1', 'text/plain', true])
    assert.deepEqual(f.parent, { id: null })
    const d = parseCreate({ '@type': 'Directory', parentId: 'F1', name: 'docs', isSubscribed: true }, r)
    assert.deepEqual([d.type, d.isSubscribed, d.parent], ['Directory', true, { id: 'F1' }])
  })

  it('names a creation id of the call as a reference and an earlier call as the id', () => {
    assert.deepEqual(parseCreate({ ...file, parentId: '#d' }, r).parent, { ref: 'd' })
    assert.deepEqual(parseCreate({ ...file, parentId: '#earlier' }, r).parent, { id: 'F-earlier' })
    assert.deepEqual(props(failing(() => parseCreate({ ...file, parentId: '#nowhere' }, r))), ['parentId'])
  })

  it('needs @type', () => {
    assert.deepEqual(props(failing(() => parseCreate({ parentId: null, name: 'x' }, r))), ['@type'])
    for (const type of ['SymLink', 'Foo', 1])
      assert.deepEqual(props(failing(() => parseCreate({ ...file, '@type': type }, r))), ['@type'])
  })

  it('refuses a missing parentId, blobId and name, naming each', () => {
    assert.deepEqual(props(failing(() => parseCreate({ '@type': 'File', name: 'x' }, r))), ['blobId', 'parentId'])
    assert.deepEqual(props(failing(() => parseCreate({ ...file, blobId: null }, r))), ['blobId'])
    assert.deepEqual(props(failing(() => parseCreate({ ...file, name: 3 }, r))), ['name'])
  })

  it('refuses properties of the other type, but ignores them as null', () => {
    assert.deepEqual(
      props(failing(() => parseCreate({ '@type': 'Directory', parentId: null, name: 'd', blobId: 'B' }, r))),
      ['blobId'],
    )
    assert.deepEqual(props(failing(() => parseCreate({ ...file, shareWith: {}, isSubscribed: true }, r))), [
      'isSubscribed',
      'shareWith',
    ])
    assert.equal(
      parseCreate({ '@type': 'Directory', parentId: null, name: 'd', blobId: null, size: null }, r).type,
      'Directory',
    )
  })

  it('refuses server-set and unknown properties and metadata', () => {
    const bad = parseCreate.bind(null)
    assert.deepEqual(
      props(failing(() => bad({ ...file, id: 'x', changed: '2026-01-01T00:00:00Z', myRights: {} }, r))),
      ['changed', 'id', 'myRights'],
    )
    assert.deepEqual(props(failing(() => bad({ ...file, nope: 1, metadata: {}, privateMetadata: {} }, r))), [
      'metadata',
      'nope',
      'privateMetadata',
    ])
  })

  it('checks the media type syntax', () => {
    for (const ok of ['text/plain', 'x-vendor/odd', 'application/vnd.a+b'])
      assert.equal(parseCreate({ ...file, mediaType: ok }, r).mediaType, ok)
    for (const bad of ['text/plain; charset=utf-8', 'nonsense', '', 5])
      assert.deepEqual(props(failing(() => parseCreate({ ...file, mediaType: bad }, r))), ['mediaType'], String(bad))
    assert.equal(parseCreate({ ...file, mediaType: null }, r).mediaType, null)
  })

  it('reads dates to the millisecond, null as now, and refuses a malformed one', () => {
    const f = parseCreate(
      { ...file, created: '2026-01-02T03:04:05.678Z', modified: null, accessed: '2026-01-02T03:04:05Z' },
      r,
    )
    assert.deepEqual(f.times, {
      created: Date.parse('2026-01-02T03:04:05.678Z'),
      modified: NOW,
      accessed: Date.parse('2026-01-02T03:04:05Z'),
    })
    for (const bad of ['2026-01-02', '2026-01-02T03:04:05', '2026-01-02t03:04:05z', 'yesterday', 5])
      assert.deepEqual(props(failing(() => parseCreate({ ...file, modified: bad }, r))), ['modified'], String(bad))
  })

  it('checks names with the store rules', () => {
    for (const bad of ['', '.', '..', 'a/b', 'a:b', 'x\u0000', 'e\u0301', 'a.', 'a ', 'x'.repeat(256), '\ud800'])
      assert.deepEqual(props(failing(() => parseCreate({ ...file, name: bad }, r))), ['name'], JSON.stringify(bad))
    assert.equal(parseCreate({ ...file, name: 'x'.repeat(255) }, r).name, 'x'.repeat(255))
    assert.deepEqual(props(failing(() => parseCreate({ ...file, name: 'trash' }, r))), ['name'])
  })

  it('keeps a client size for the caller to compare with the blob', () => {
    assert.equal(parseCreate({ ...file, size: 5 }, r).size, 5)
    assert.deepEqual(props(failing(() => parseCreate({ ...file, size: -1 }, r))), ['size'])
  })

  it('answers forbidden for a registered role and invalidProperties for another', () => {
    const dir = { '@type': 'Directory', parentId: null, name: 'd' }
    for (const role of ['trash', 'documents'])
      assert.equal(failing(() => parseCreate({ ...dir, role }, r)).type, 'forbidden')
    assert.deepEqual(props(failing(() => parseCreate({ ...dir, role: 'no-such' }, r))), ['role'])
    assert.equal(parseCreate({ ...dir, role: null }, r).type, 'Directory')
  })

  it('refuses a rights object that splits mayRename and mayDelete, an unknown key and a non-boolean', () => {
    const dir = { '@type': 'Directory', parentId: null, name: 'd' }
    assert.deepEqual(props(failing(() => parseCreate({ ...dir, shareWith: { Pa: { mayRename: true } } }, r))), [
      'shareWith',
    ])
    assert.deepEqual(props(failing(() => parseCreate({ ...dir, shareWith: { Pa: { mayFly: true } } }, r))), [
      'shareWith',
    ])
    assert.deepEqual(props(failing(() => parseCreate({ ...dir, shareWith: { Pa: { mayRead: 1 } } }, r))), ['shareWith'])
    assert.deepEqual(
      parseCreate({ ...dir, shareWith: { Pa: { mayRead: true, mayRename: true, mayDelete: true } } }, r).shareWith,
      {
        Pa: { mayRead: true, mayRename: true, mayDelete: true },
      },
    )
  })
})

describe('parseUpdate', () => {
  const file = {
    '@type': 'File',
    id: 'F1',
    parentId: 'P',
    name: 'a.txt',
    created: '2026-01-01T00:00:00Z',
    modified: '2026-01-01T00:00:00Z',
    accessed: '2026-01-01T00:00:00Z',
    changed: '2026-01-01T00:00:00Z',
    blobId: 'B1',
    size: 4,
    mediaType: 'text/plain',
    executable: false,
  }
  const dir = {
    '@type': 'Directory',
    id: 'D1',
    parentId: null,
    name: 'docs',
    created: '2026-01-01T00:00:00Z',
    modified: '2026-01-01T00:00:00Z',
    accessed: '2026-01-01T00:00:00Z',
    changed: '2026-01-01T00:00:00Z',
    isSubscribed: true,
    myRights: { mayRead: true },
    shareWith: null,
    role: null,
    'harakamail.com:trashedFrom': null,
  }

  it('reads a rename and a move', () => {
    const u = parseUpdate(file, { name: 'b.txt', parentId: null }, r)
    assert.deepEqual([u.name, u.parent], ['b.txt', { id: null }])
  })

  it('treats a value equal to the current one as no change, so server-set properties may be sent back', () => {
    const u = parseUpdate(file, { name: 'a.txt', size: 4, id: 'F1', changed: file.changed, mediaType: 'text/plain' }, r)
    assert.deepEqual(u, { times: {} })
  })

  it('refuses a changed server-set property and a changed @type', () => {
    for (const p of ['id', 'changed', '@type', 'myRights']) {
      const e = failing(() => parseUpdate(dir, { [p]: 'different' }, r))
      assert.deepEqual([e.type, props(e)], ['invalidProperties', [p]])
    }
  })

  it('takes a size only to compare it with a new blob', () => {
    assert.equal(parseUpdate(file, { blobId: 'B2', size: 9 }, r).size, 9)
  })

  it('refuses unknown properties and metadata paths before the patch is applied', () => {
    assert.deepEqual(props(failing(() => parseUpdate(file, { 'metadata/x': 1, nope: 2 }, r))), ['metadata', 'nope'])
  })

  it('maps null to the default and the server time', () => {
    const u = parseUpdate(
      { ...file, mediaType: 'text/html', executable: true },
      { mediaType: null, executable: null, modified: null },
      r,
    )
    assert.deepEqual([u.mediaType, u.executable, u.times], ['application/octet-stream', false, { modified: NOW }])
  })

  it('refuses null for name, parentId stays a value, blobId needs a value', () => {
    assert.deepEqual(props(failing(() => parseUpdate(file, { name: null }, r))), ['name'])
    assert.deepEqual(props(failing(() => parseUpdate(file, { blobId: null }, r))), ['blobId'])
    assert.deepEqual(parseUpdate(file, { parentId: null }, r).parent, { id: null })
  })

  it('refuses a property of the other type unless null', () => {
    assert.deepEqual(props(failing(() => parseUpdate(file, { isSubscribed: true }, r))), ['isSubscribed'])
    assert.deepEqual(props(failing(() => parseUpdate(dir, { blobId: 'B' }, r))), ['blobId'])
    assert.deepEqual(parseUpdate(file, { role: null, shareWith: null }, r), { times: {} })
  })

  it('reads isSubscribed, with null as the account default', () => {
    assert.equal(parseUpdate({ ...dir, isSubscribed: false }, { isSubscribed: true }, r).isSubscribed, true)
    assert.equal(parseUpdate({ ...dir, isSubscribed: false }, { isSubscribed: null }, r).isSubscribed, null)
    assert.equal('isSubscribed' in parseUpdate(dir, { isSubscribed: true }, r), false)
    assert.deepEqual(props(failing(() => parseUpdate(dir, { isSubscribed: 'yes' }, r))), ['isSubscribed'])
  })

  it('patches shareWith by key and by right, and refuses overlapping or parentless patches', () => {
    const shared = { ...dir, shareWith: { Pa: { mayRead: true, mayShare: false } } }
    assert.deepEqual(parseUpdate(shared, { 'shareWith/Pb': { mayRead: true } }, r).shareWith, {
      Pa: { mayRead: true, mayShare: false },
      Pb: { mayRead: true },
    })
    assert.deepEqual(parseUpdate(shared, { 'shareWith/Pa/mayShare': true }, r).shareWith, {
      Pa: { mayRead: true, mayShare: true },
    })
    assert.deepEqual(parseUpdate(shared, { 'shareWith/Pa': null }, r).shareWith, {})
    assert.equal(failing(() => parseUpdate(shared, { shareWith: {}, 'shareWith/Pa': null }, r)).type, 'invalidPatch')
    assert.equal(failing(() => parseUpdate(shared, { 'shareWith/Px/mayRead': true }, r)).type, 'invalidPatch')
    assert.equal(failing(() => parseUpdate(dir, { 'shareWith/__proto__/x': true }, r)).type, 'invalidPatch')
  })

  it('refuses a role change, forbidden for a registered role and invalid for another', () => {
    assert.equal(failing(() => parseUpdate(dir, { role: 'trash' }, r)).type, 'forbidden')
    assert.deepEqual(props(failing(() => parseUpdate(dir, { role: 'no-such' }, r))), ['role'])
    assert.equal(failing(() => parseUpdate({ ...dir, role: 'trash' }, { role: null }, r)).type, 'forbidden')
    assert.deepEqual(parseUpdate({ ...dir, role: 'trash' }, { role: 'trash' }, r), { times: {} })
  })

  it('reads clearing trashedFrom as a restore and refuses setting it', () => {
    const trashed = { ...file, 'harakamail.com:trashedFrom': { parentId: null, name: 'a.txt', at: file.created } }
    assert.equal(parseUpdate(trashed, { 'harakamail.com:trashedFrom': null }, r).restore, true)
    assert.equal(parseUpdate(file, { 'harakamail.com:trashedFrom': null }, r).restore, undefined)
    assert.deepEqual(props(failing(() => parseUpdate(file, { 'harakamail.com:trashedFrom': { name: 'x' } }, r))), [
      'harakamail.com:trashedFrom',
    ])
  })

  it('refuses a name no top-level node may have only when the node ends up at the top level', () => {
    assert.deepEqual(props(failing(() => parseUpdate({ ...file, parentId: null }, { name: 'Trash' }, r))), ['name'])
    assert.equal(parseUpdate(file, { name: 'Trash' }, r).name, 'Trash')
  })
})

describe('parseUtcDate and rightsMap', () => {
  it('reads RFC 8620 UTCDate only', () => {
    assert.equal(parseUtcDate('2026-01-02T03:04:05Z'), Date.parse('2026-01-02T03:04:05Z'))
    assert.equal(parseUtcDate('2026-13-02T03:04:05Z'), null)
    assert.equal(parseUtcDate(5), null)
  })

  it('treats a missing map as empty', () => {
    assert.deepEqual(rightsMap(null), {})
    assert.equal(rightsMap([]), null)
  })
})

describe('filesSetError', () => {
  const err = (
    code: ConstructorParameters<typeof FilesError>[0],
    more: ConstructorParameters<typeof FilesError>[2] = {},
  ) => new FilesError(code, 'x', more)

  it('maps a missing node by what the entry was doing', () => {
    assert.deepEqual(filesSetError(err('FILES_NO_NODE'), 'update').toJSON().type, 'notFound')
    assert.deepEqual(filesSetError(err('FILES_NO_NODE'), 'create').toJSON(), {
      type: 'invalidProperties',
      description: 'x',
      properties: ['parentId'],
    })
  })

  it('maps the other codes to the SetError of the table', () => {
    const type = (code: Parameters<typeof err>[0], more?: Parameters<typeof err>[1]) =>
      filesSetError(err(code, more), 'update').type
    assert.equal(type('FILES_NO_PERMISSION'), 'forbidden')
    assert.equal(type('FILES_LOCKED'), 'forbidden')
    assert.equal(type('FILES_EXISTS'), 'alreadyExists')
    assert.equal(type('FILES_HAS_CHILDREN'), 'nodeHasChildren')
    assert.equal(type('FILES_CYCLE'), 'invalidProperties')
    assert.equal(type('FILES_NAME_INVALID'), 'invalidProperties')
    assert.equal(type('FILES_NOT_DIRECTORY'), 'invalidProperties')
    assert.equal(type('FILES_IS_DIRECTORY'), 'invalidProperties')
    assert.equal(type('FILES_TOO_DEEP'), 'invalidProperties')
    assert.equal(type('FILES_NO_LOCK'), 'forbidden')
    assert.equal(type('FILES_PRECONDITION'), 'forbidden')
    assert.equal(type('FILES_BLOB_MISSING'), 'blobNotFound')
    assert.equal(type('FILES_UNSUPPORTED'), 'invalidProperties')
    assert.equal(type('FILES_DIGEST'), 'invalidProperties')
    assert.equal(type('FILES_ROLE'), 'forbidden')
    assert.equal(type('FILES_TOO_BIG'), 'tooLarge')
    assert.equal(type('FILES_OVER_QUOTA'), 'overQuota')
    assert.equal(type('FILES_TOO_MANY'), 'forbidden')
    assert.equal(type('FILES_TOO_MANY', { reason: 'nodes' }), 'overQuota')
    assert.equal(type('FILES_BUSY'), 'serverUnavailable')
  })

  it('names the sibling that holds a name or a role', () => {
    const e = filesSetError(err('FILES_EXISTS', { existingId: 'F9' as never }), 'create').toJSON()
    assert.deepEqual(e, { type: 'alreadyExists', description: 'x', existingId: 'F9' })
    assert.equal(filesSetError(err('FILES_ROLE', { existingId: 'F9' as never }), 'update').type, 'alreadyExists')
  })

  it('lets a failure of the whole store through', () => {
    for (const code of ['FILES_EXPIRED', 'FILES_CORRUPT', 'FILES_UNAVAILABLE'] as const)
      assert.throws(() => filesSetError(err(code), 'update'), FilesError)
    assert.throws(() => filesSetError(new Error('boom'), 'update'), /boom/)
  })
})

describe('filesMethodError', () => {
  const type = (code: ConstructorParameters<typeof FilesError>[0]) => {
    try {
      filesMethodError(new FilesError(code, 'x'))
    } catch (err) {
      return err instanceof MethodError ? err.type : `thrown ${(err as Error).message}`
    }
    return 'returned'
  }

  it('maps the store refusals that concern the whole call', () => {
    assert.equal(type('FILES_NO_NODE'), 'accountNotSupportedByMethod')
    assert.equal(type('FILES_EXPIRED'), 'cannotCalculateChanges')
    assert.equal(type('FILES_PRECONDITION'), 'stateMismatch')
    assert.equal(type('FILES_BUSY'), 'serverUnavailable')
    assert.equal(type('FILES_TOO_MANY'), 'requestTooLarge')
    assert.equal(type('FILES_CORRUPT'), 'thrown x')
  })

  it('lets other errors through and wraps a read', async () => {
    assert.throws(() => filesMethodError(new Error('boom')), /boom/)
    await assert.rejects(
      asMethod(() => Promise.reject(new FilesError('FILES_EXPIRED', 'x'))),
      MethodError,
    )
    assert.equal(await asMethod(async () => 5), 5)
  })
})
