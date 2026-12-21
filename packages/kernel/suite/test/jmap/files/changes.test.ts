import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { FileNodeId, FilesChange } from '#files'
import { MethodError } from '../../../src/jmap/errors.ts'
import { reduceChanges } from '../../../src/jmap/files/changes.ts'

const id = (s: string) => s as FileNodeId
const put = (token: bigint, node: string, createdToken: bigint): FilesChange => ({
  op: 'put',
  token,
  node: id(node),
  parent: id('root'),
  name: node,
  isDir: false,
  createdToken,
})
const remove = (token: bigint, node: string, createdToken: bigint): FilesChange => ({
  op: 'remove',
  token,
  node: id(node),
  parent: id('root'),
  name: node,
  isDir: false,
  createdToken,
})
const acl = (token: bigint, node: string): FilesChange => ({ op: 'acl', token, node: id(node) })

const run = (
  changes: FilesChange[],
  over: { more?: boolean; token?: bigint; max?: number | null; owner?: boolean } = {},
) =>
  reduceChanges(
    { changes, more: over.more ?? false, token: over.token ?? 9n },
    { since: 2n, sinceState: 'f2', maxChanges: over.max ?? null, isOwner: over.owner ?? true },
  )

describe('reduceChanges', () => {
  it('sorts nodes into created, updated and destroyed by what the last commit says', () => {
    const r = run([put(3n, 'new', 3n), put(4n, 'old', 1n), remove(5n, 'gone', 1n)])
    assert.deepEqual([r.created, r.updated, r.destroyed], [['new'], ['old'], ['gone']])
    assert.deepEqual([r.oldState, r.newState, r.hasMoreChanges], ['f2', 'f9', false])
  })

  it('reports a node created and changed again as created once, and created then removed as nothing', () => {
    const r = run([put(3n, 'a', 3n), put(4n, 'a', 3n), put(3n, 'b', 3n), remove(5n, 'b', 3n)])
    assert.deepEqual([r.created, r.updated, r.destroyed], [['a'], [], []])
  })

  it('keeps a renamed or moved node (remove and put in one commit) alive', () => {
    const r = run([remove(3n, 'a', 1n), put(3n, 'a', 1n)])
    assert.deepEqual([r.created, r.updated, r.destroyed], [[], ['a'], []])
  })

  it('reports a directory whose ACL changed as updated, to its owner', () => {
    assert.deepEqual(run([acl(3n, 'd')]).updated, ['d'])
  })

  it('cannot follow an ACL change for a sharee', () => {
    assert.throws(
      () => run([acl(3n, 'd')], { owner: false }),
      (e) => e instanceof MethodError && e.type === 'cannotCalculateChanges',
    )
  })

  it('ignores the root row', () => {
    assert.deepEqual(run([put(3n, 'root', 1n)]).updated, [])
  })

  it('answers an empty log with the current token', () => {
    const r = run([], { token: 2n })
    assert.deepEqual([r.created, r.updated, r.destroyed, r.newState], [[], [], [], 'f2'])
  })

  it('stops before the commit that passes maxChanges, with the token of the last whole commit', () => {
    const r = run([put(3n, 'a', 1n), put(4n, 'b', 1n), put(5n, 'c', 1n)], { max: 2 })
    assert.deepEqual([r.updated, r.hasMoreChanges, r.newState], [['a', 'b'], true, 'f4'])
  })

  it('cannot follow one commit that alone passes maxChanges', () => {
    assert.throws(
      () => run([put(3n, 'a', 1n), put(3n, 'b', 1n)], { max: 1 }),
      (e) => e instanceof MethodError && e.type === 'cannotCalculateChanges',
    )
  })

  it('drops the last commit of a cut read, which may be partial', () => {
    const r = run([put(3n, 'a', 1n), put(4n, 'b', 1n)], { more: true })
    assert.deepEqual([r.updated, r.hasMoreChanges, r.newState], [['a'], true, 'f3'])
  })

  it('cannot follow a cut read with no whole commit', () => {
    assert.throws(
      () => run([put(3n, 'a', 1n)], { more: true }),
      (e) => e instanceof MethodError,
    )
  })
})
