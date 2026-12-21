import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { PrincipalId } from 'haraka/core'
import { type FileLock, type FileNodeId, FilesError } from '#files'
import { type DavError, type ErrorContext, errorResponse, fromFilesError } from '#dav'

const ctx: ErrorContext = {
  denied: { href: '/dav/files/a/f', privilege: '{DAV:}write-content' },
  exists: 412,
  hrefOf: async (id) => `/dav/files/a/${id}`,
}
const dav = (code: ConstructorParameters<typeof FilesError>[0], over: Partial<ErrorContext> = {}, opts = {}) =>
  fromFilesError(new FilesError(code, code, opts), { ...ctx, ...over })
const body = async (e: DavError) => (e.condition === null ? '' : await errorResponse(e).text())

describe('fromFilesError', () => {
  const plain: [ConstructorParameters<typeof FilesError>[0], number][] = [
    ['FILES_NO_NODE', 404],
    ['FILES_NOT_DIRECTORY', 409],
    ['FILES_IS_DIRECTORY', 405],
    ['FILES_HAS_CHILDREN', 403],
    ['FILES_CYCLE', 403],
    ['FILES_ROLE', 403],
    ['FILES_TOO_BIG', 413],
    ['FILES_PRECONDITION', 412],
    ['FILES_DIGEST', 400],
    ['FILES_UNSUPPORTED', 501],
    ['FILES_BLOB_MISSING', 500],
    ['FILES_CORRUPT', 500],
  ]
  for (const [code, status] of plain)
    it(`${code} is ${status}`, async () => assert.equal((await dav(code)).status, status))

  it('names the resource and privilege of a refusal', async () => {
    const e = await dav('FILES_NO_PERMISSION')
    assert.equal(e.status, 403)
    const text = await body(e)
    assert.ok(text.includes('need-privileges') && text.includes('/dav/files/a/f') && text.includes('write-content'))
  })
  it('lets the method pick 405 or 412 for a taken name', async () => {
    assert.equal((await dav('FILES_EXISTS', { exists: 405 })).status, 405)
    assert.equal((await dav('FILES_EXISTS')).status, 412)
  })
  it('sends the invalid-name and path-too-long conditions', async () => {
    assert.ok((await body(await dav('FILES_NAME_INVALID'))).includes('invalid-name'))
    assert.ok((await body(await dav('FILES_TOO_DEEP'))).includes('path-too-long'))
  })
  it('tells which limit FILES_TOO_MANY hit', async () => {
    const limit = (reason: string) => dav('FILES_TOO_MANY', {}, { reason })
    assert.ok((await body(await limit('locks'))).includes('too-many-locks'))
    assert.ok((await body(await limit('subtree'))).includes('too-many-nodes'))
    for (const reason of ['nodes', 'children', 'query', 'name']) assert.equal((await limit(reason)).status, 507, reason)
    const plainLimit = await dav('FILES_TOO_MANY')
    assert.deepEqual([plainLimit.status, plainLimit.condition], [507, null])
  })
  it('sends quota-not-exceeded with 507', async () => {
    const e = await dav('FILES_OVER_QUOTA')
    assert.equal(e.status, 507)
    assert.ok((await body(e)).includes('quota-not-exceeded'))
  })
  it('names the lock root of a locked node', async () => {
    const lock = { node: 'root1' as FileNodeId, token: 't', principal: 'p' as PrincipalId } as FileLock
    const e = await dav('FILES_LOCKED', {}, { lock })
    assert.equal(e.status, 423)
    assert.ok((await body(e)).includes('<d:lock-token-submitted><d:href>/dav/files/a/root1</d:href>'))
  })
  it('still answers 423 when the lock root cannot be placed', async () => {
    const e = await dav(
      'FILES_LOCKED',
      { hrefOf: () => Promise.reject(new Error('gone')) },
      { blocked: 'x' as FileNodeId },
    )
    assert.equal(e.status, 423)
    assert.ok((await body(e)).includes('lock-token-submitted'))
  })
  it('maps a missing lock to the refresh condition', async () => {
    const e = await dav('FILES_NO_LOCK')
    assert.equal(e.status, 412)
    assert.ok((await body(e)).includes('lock-token-matches-request-uri'))
  })
  it('says valid-sync-token for an expired token', async () =>
    assert.ok((await body(await dav('FILES_EXPIRED'))).includes('valid-sync-token')))
  it('asks to retry after a busy or an unavailable store', async () => {
    assert.equal((await dav('FILES_BUSY')).headers['retry-after'], '1')
    const away = await dav('FILES_UNAVAILABLE')
    assert.deepEqual([away.status, away.headers['retry-after']], [503, '30'])
  })
  it('rethrows what is not a FilesError', async () => {
    await assert.rejects(fromFilesError(new TypeError('x'), ctx), TypeError)
  })
})
