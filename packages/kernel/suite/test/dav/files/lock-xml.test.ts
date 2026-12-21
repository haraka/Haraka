import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { PrincipalId } from 'haraka/core'
import type { FileLock, FileNodeId } from '#files'
import { type activeLock, DavError, lockBody, parseLockInfo, parseXml, serializeXml } from '#dav'

const NS = 'xmlns:D="DAV:"'
const info = (body: string) => parseLockInfo(parseXml(`<D:lockinfo ${NS}>${body}</D:lockinfo>`))
const status = (n: number) => (e: unknown) => e instanceof DavError && e.status === n

const lock: FileLock = {
  token: 'urn:uuid:11111111-1111-4111-8111-111111111111',
  node: 'n1' as FileNodeId,
  principal: 'p1' as PrincipalId,
  owner: '<D:owner xmlns:D="DAV:"><D:href>mailto:a@x</D:href></D:owner>',
  infinite: false,
  expiresAt: 0,
}

describe('parseLockInfo', () => {
  const exclusive = '<D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype>'
  it('reads an exclusive write lock and keeps the owner as sent', () => {
    const got = info(`${exclusive}<D:owner><D:href>mailto:a@x</D:href></D:owner>`)
    assert.match(got.owner ?? '', /mailto:a@x/)
    assert.equal(info(exclusive).owner, null)
  })
  it('refuses a shared lock and another type with 501', () => {
    assert.throws(() => info('<D:lockscope><D:shared/></D:lockscope><D:locktype><D:write/></D:locktype>'), status(501))
    assert.throws(
      () => info('<D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:read/></D:locktype>'),
      status(501),
    )
  })
  it('refuses a body that is not a lockinfo or lacks scope or type with 400', () => {
    assert.throws(() => parseLockInfo(parseXml('<a/>')), status(400))
    assert.throws(() => info('<D:lockscope><D:exclusive/></D:lockscope>'), status(400))
    assert.throws(() => info('<D:locktype><D:write/></D:locktype>'), status(400))
  })
  it('refuses an owner above the limit with 400', () =>
    assert.throws(() => info(`${exclusive}<D:owner>${'x'.repeat(5000)}</D:owner>`), status(400)))
})

describe('activeLock', () => {
  const view = (over: Partial<Parameters<typeof activeLock>[0]> = {}) => ({
    lock,
    root: '/dav/files/a/f',
    seconds: 600,
    mine: true,
    ownerName: null,
    ...over,
  })
  it('shows the token, owner and root of the creator', () => {
    const xml = serializeXml(lockBody([view()]), false)
    for (const part of [
      '<d:locktype><d:write/></d:locktype>',
      '<d:lockscope><d:exclusive/></d:lockscope>',
      '<d:depth>0</d:depth>',
      '<d:timeout>Second-600</d:timeout>',
      `<d:locktoken><d:href>${lock.token}</d:href></d:locktoken>`,
      '<d:lockroot><d:href>/dav/files/a/f</d:href></d:lockroot>',
      'mailto:a@x',
    ])
      assert.ok(xml.includes(part), part)
  })
  it('hides the token of another principal and names its owner', () => {
    const xml = serializeXml(lockBody([view({ mine: false, ownerName: 'Bob' })]), false)
    assert.ok(!xml.includes('locktoken'))
    assert.ok(xml.includes('<d:owner>Bob</d:owner>'))
    assert.ok(!xml.includes('mailto'))
  })
  it('says infinity for a deep lock and survives a broken stored owner', () => {
    const xml = serializeXml(lockBody([view({ lock: { ...lock, infinite: true, owner: '<broken' } })]), false)
    assert.ok(xml.includes('<d:depth>infinity</d:depth>'))
    assert.ok(!xml.includes('owner'))
  })
  it('is an empty lockdiscovery without locks', () =>
    assert.equal(serializeXml(lockBody([]), false).includes('<d:lockdiscovery/>'), true))
})
