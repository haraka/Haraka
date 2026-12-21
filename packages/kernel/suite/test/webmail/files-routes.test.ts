import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatRoute, parseRoute, type Route } from '../../src/webmail/routes.ts'

const files = (
  place: 'folder' | 'trash' | 'shared',
  folder: string | null,
  node: string | null,
  account?: string,
): Route => ({
  kind: 'files',
  place,
  folder,
  node,
  ...(account === undefined ? {} : { account }),
})

test('files routes round-trip: root, folder, folder with a node, trash, shared', () => {
  const cases: [string, Route][] = [
    ['#/files', files('folder', null, null)],
    ['#/files/folder/F1', files('folder', 'F1', null)],
    ['#/files/folder/F1/node/N1', files('folder', 'F1', 'N1')],
    ['#/files/trash', files('trash', null, null)],
    ['#/files/trash/node/N1', files('trash', null, 'N1')],
    ['#/files/shared', files('shared', null, null)],
  ]
  for (const [hash, route] of cases) {
    assert.deepEqual(parseRoute(hash), route, hash)
    assert.equal(formatRoute(route), hash)
  }
})

test('a node in the top level opens under the root', () => {
  assert.deepEqual(parseRoute('#/files/node/N1'), files('folder', null, 'N1'))
  assert.equal(formatRoute(files('folder', null, 'N1')), '#/files/node/N1')
})

test('files route under an account prefix', () => {
  assert.deepEqual(parseRoute('#/account/A2/files/folder/F9'), files('folder', 'F9', null, 'A2'))
  assert.equal(formatRoute(files('folder', 'F9', null, 'A2')), '#/account/A2/files/folder/F9')
  assert.equal(formatRoute(files('folder', null, null, 'A2')), '#/account/A2/files')
})

test('an unknown place or an empty id parses to the root; percent-encoded ids decode once', () => {
  assert.deepEqual(parseRoute('#/files/elsewhere/x'), files('folder', null, null))
  assert.deepEqual(parseRoute('#/files/folder/'), files('folder', null, null))
  assert.deepEqual(parseRoute('#/files/folder/a%2Fb/node/c%2520d'), files('folder', 'a/b', 'c%20d'))
  assert.equal(formatRoute(files('folder', 'a/b', 'c d')), '#/files/folder/a%2Fb/node/c%20d')
})
