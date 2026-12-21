import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import { DavError, lockTimeout, lockTokenOf, mediaTypeOf, preconditionOf, reprDigestOf, requestedMtime } from '#dav'

const req = (headers: Record<string, string>) => new Request('http://x.test/', { method: 'PUT', headers })
const status = (status: number) => (e: unknown) => e instanceof DavError && e.status === status

describe('requestedMtime (X-OC-Mtime)', () => {
  const now = Date.UTC(2026, 0, 1)
  it('reads whole seconds as ms', () => assert.equal(requestedMtime('1700000000', now), 1_700_000_000_000))
  it('accepts zero and one day ahead', () => {
    assert.equal(requestedMtime('0', now), 0)
    assert.equal(requestedMtime(String(now / 1000 + 86400), now), now + 86_400_000)
  })
  for (const bad of ['abc', '-5', '99999999999', '1.5', '', '1e3', ' 5'])
    it(`ignores ${JSON.stringify(bad)}`, () => assert.equal(requestedMtime(bad, now), null))
  it('ignores a missing header', () => assert.equal(requestedMtime(null, now), null))
})

describe('mediaTypeOf', () => {
  it('keeps type and subtype only, lower-case', () =>
    assert.equal(mediaTypeOf(req({ 'content-type': 'Text/Plain; charset=utf-8' })), 'text/plain'))
  it('is undefined without a header or with an empty one', () => {
    assert.equal(mediaTypeOf(req({})), undefined)
    assert.equal(mediaTypeOf(req({ 'content-type': ' ' })), undefined)
  })
  for (const bad of ['no/slash/@', 'text', '/plain', 'text/', 'te xt/plain', 'text/pl\\ain'])
    it(`refuses ${bad} with 400`, () => assert.throws(() => mediaTypeOf(req({ 'content-type': bad })), status(400)))
})

describe('reprDigestOf', () => {
  const digest = createHash('sha256').update('hello')
  const hex = digest.copy().digest('hex')
  const b64 = digest.digest('base64')
  it('reads sha-256 of Repr-Digest as hex', () =>
    assert.equal(reprDigestOf(req({ 'repr-digest': `sha-256=:${b64}:` })), hex))
  it('reads Content-Digest too, and skips other algorithms', () =>
    assert.equal(reprDigestOf(req({ 'content-digest': `sha-512=:AAAA:, sha-256=:${b64}:` })), hex))
  it('is null without a digest header', () => assert.equal(reprDigestOf(req({})), null))
  it('refuses a header with no sha-256 as 400', () =>
    assert.throws(() => reprDigestOf(req({ 'repr-digest': 'sha-512=:AAAA:' })), status(400)))
  it('refuses a sha-256 that is not 32 bytes', () =>
    assert.throws(() => reprDigestOf(req({ 'repr-digest': 'sha-256=:AAAA:' })), status(400)))
  it('refuses a sha-256 that is not a byte sequence', () =>
    assert.throws(() => reprDigestOf(req({ 'repr-digest': 'sha-256=AAAA' })), status(400)))
})

describe('preconditionOf', () => {
  const current = { etag: 'b1' }
  it('is none without headers', () => assert.deepEqual(preconditionOf(req({}), current), { type: 'none' }))
  it('maps If-None-Match: * to absent', () =>
    assert.deepEqual(preconditionOf(req({ 'if-none-match': '*' }), current), { type: 'absent' }))
  it('maps If-Match: * to exists', () =>
    assert.deepEqual(preconditionOf(req({ 'if-match': '*' }), current), { type: 'exists' }))
  it('hands one strong If-Match tag to the store', () =>
    assert.deepEqual(preconditionOf(req({ 'if-match': '"b1"' }), current), { type: 'etag', etag: 'b1' }))
  it('fails a stale If-Match with 412', () =>
    assert.throws(() => preconditionOf(req({ 'if-match': '"b0"' }), current), status(412)))
  it('fails If-Match on a missing node with 412', () =>
    assert.throws(() => preconditionOf(req({ 'if-match': '"b1"' }), null), status(412)))
  it('never matches a weak tag in If-Match', () =>
    assert.throws(() => preconditionOf(req({ 'if-match': 'W/"b1"' }), current), status(412)))
  it('picks the matching tag of a list', () =>
    assert.deepEqual(preconditionOf(req({ 'if-match': '"x", "b1"' }), current), { type: 'etag', etag: 'b1' }))
  it('fails If-None-Match on the current tag with 412', () =>
    assert.throws(() => preconditionOf(req({ 'if-none-match': '"b1"' }), current), status(412)))
  it('weakly matches If-None-Match', () =>
    assert.throws(() => preconditionOf(req({ 'if-none-match': 'W/"b1"' }), current), status(412)))
  it('lets another If-None-Match tag through', () =>
    assert.deepEqual(preconditionOf(req({ 'if-none-match': '"zz"' }), current), { type: 'none' }))
  it('ignores a malformed list', () =>
    assert.deepEqual(preconditionOf(req({ 'if-match': 'junk' }), current), { type: 'none' }))
})

describe('lockTimeout', () => {
  const cap = 3600
  const cases: [string | null, number][] = [
    ['Second-300', 300],
    ['Infinite', cap],
    ['Second-99999999', cap],
    ['Infinite, Second-4100000000', cap],
    ['abc', cap],
    [null, cap],
    ['abc, Second-120', 120],
    ['Second-0', 0],
  ]
  for (const [header, want] of cases) it(`${header} gives ${want}`, () => assert.equal(lockTimeout(header, cap), want))
})

describe('lockTokenOf', () => {
  const token = 'urn:uuid:11111111-1111-4111-8111-111111111111'
  it('reads the bracketed form', () => assert.equal(lockTokenOf(`<${token}>`), token))
  it('reads the form Windows sends, without brackets', () => assert.equal(lockTokenOf(token), token))
  it('is null when missing', () => assert.equal(lockTokenOf(null), null))
})
