import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { DavError, directoryHref, filesHref, memberHref, parseDestination, parseFilesPath } from '#dav'

const acct = 'acct-alice' as AccountId
const bad = (status: number) => (e: unknown) => e instanceof DavError && e.status === status
const url = new URL('http://dav.test/dav/files/acct-alice/f')

const segmentsOf = (pathname: string) => {
  const path = parseFilesPath(pathname)?.path
  return path?.type === 'account' ? path.segments : null
}

describe('parseFilesPath', () => {
  it('names the root', () => assert.deepEqual(parseFilesPath('/dav/files/'), { path: { type: 'root' }, slash: true }))
  it('takes the mount without its slash as the root too', () =>
    assert.deepEqual(parseFilesPath('/dav/files')?.path, { type: 'root' }))
  it('is not for other mounts', () => {
    assert.equal(parseFilesPath('/dav/calendars/x/'), null)
    assert.equal(parseFilesPath('/dav/filesx/y'), null)
  })
  it('splits account and segments and notes the closing slash', () => {
    assert.deepEqual(parseFilesPath('/dav/files/acct-alice/a/b'), {
      path: { type: 'account', account: acct, segments: ['a', 'b'] },
      slash: false,
    })
    assert.deepEqual(parseFilesPath('/dav/files/acct-alice/'), {
      path: { type: 'account', account: acct, segments: [] },
      slash: true,
    })
  })
  it('normalises to NFC so Finder paths find the node', () =>
    assert.deepEqual(segmentsOf('/dav/files/acct-alice/u%CC%88.txt'), ['\u00fc.txt']))
  it('decodes once', () => assert.deepEqual(segmentsOf('/dav/files/acct-alice/%252e'), ['%2e']))
  for (const target of [
    '/dav/files/acct-alice/a%2Fb',
    '/dav/files/acct-alice/a%00b',
    '/dav/files/acct-alice/%FC.txt',
    '/dav/files/acct-alice//x',
    '/dav/files/acct-alice/%2e%2e%2fx',
    '/dav/files/acct-alice/%2e./x',
    '/dav/files//x',
  ])
    it(`refuses ${target} with 400`, () => assert.throws(() => parseFilesPath(target), bad(400)))
})

describe('hrefs', () => {
  it('encodes each segment and ends a directory with a slash', () => {
    assert.equal(filesHref(acct, ['a b', '100%', '#x', 'a&b'], true), '/dav/files/acct-alice/a%20b/100%25/%23x/a%26b/')
    assert.equal(filesHref(acct, ['f.txt'], false), '/dav/files/acct-alice/f.txt')
    assert.equal(filesHref(acct, [], true), '/dav/files/acct-alice/')
  })
  it('builds members under their parent', () => {
    assert.equal(memberHref('/dav/files/a/d/', 'ü b', false), '/dav/files/a/d/%C3%BC%20b')
    assert.equal(memberHref('/dav/files/a/', 'sub', true), '/dav/files/a/sub/')
  })
  it('keeps the spelling of a request path', () =>
    assert.equal(directoryHref('/dav/files/a/u%CC%88'), '/dav/files/a/u%CC%88/'))
})

describe('parseDestination', () => {
  it('reads an absolute URL and a path', () => {
    for (const d of ['http://dav.test/dav/files/acct-alice/g', '/dav/files/acct-alice/g'])
      assert.deepEqual(parseDestination(d, url).path, { type: 'account', account: acct, segments: ['g'] })
  })
  it('refuses another host with 502', () =>
    assert.throws(() => parseDestination('https://other.example/dav/files/acct-alice/x', url), bad(502)))
  it('refuses another namespace of this host with 502', () => {
    assert.throws(() => parseDestination('/dav/calendars/acct-alice/x', url), bad(502))
    assert.throws(() => parseDestination('/dav/files/acct-alice/../../calendars/x', url), bad(502))
  })
  for (const d of [
    'http://user:pw@dav.test/dav/files/acct-alice/x',
    '/dav/files/acct-alice/x?q=1',
    '/dav/files/acct-alice/x?',
    '/dav/files/acct-alice/x#f',
    '/dav/files/acct-alice//x',
    '/dav/files/acct-alice/a%2Fb',
    'http://[bad',
  ])
    it(`refuses ${d} with 400`, () => assert.throws(() => parseDestination(d, url), bad(400)))
  it('reports the pathname for Location', () =>
    assert.equal(parseDestination('/dav/files/acct-alice/a%20b', url).pathname, '/dav/files/acct-alice/a%20b'))
})
