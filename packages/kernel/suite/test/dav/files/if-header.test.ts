import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { DavError, evaluateIf, type IfResource, parseIf } from '#dav'

const lock = 'urn:uuid:11111111-1111-4111-8111-111111111111'
const other = 'urn:uuid:22222222-2222-4222-8222-222222222222'

const resources: Record<string, IfResource | null> = {
  '/dav/files/a/f': { tokens: [lock], etag: 'blob1' },
  '/dav/files/a/g': { tokens: [], etag: 'blob2' },
  '/dav/files/a/d/': { tokens: [lock], etag: null },
}
const lookup = async (path: string | null) => resources[path ?? '/dav/files/a/f'] ?? null

describe('parseIf', () => {
  it('reads untagged lists of tokens, entity tags and Not', () => {
    const lists = parseIf(`(<${lock}> ["abc"]) (Not <DAV:no-lock>)`)
    assert.deepEqual(lists, [
      {
        tag: null,
        conditions: [
          { not: false, token: lock },
          { not: false, etag: { weak: false, value: 'abc' } },
        ],
      },
      { tag: null, conditions: [{ not: true, token: 'DAV:no-lock' }] },
    ])
  })
  it('reads tagged lists', () => {
    const lists = parseIf(`</dav/files/a/f> (<${lock}>) </dav/files/a/g> ([W/"x"])`)
    assert.deepEqual(
      lists.map((l) => l.tag),
      ['/dav/files/a/f', '/dav/files/a/g'],
    )
    assert.deepEqual(lists[1]?.conditions, [{ not: false, etag: { weak: true, value: 'x' } }])
  })
  it('accepts an entity tag that holds a bracket', () => {
    assert.deepEqual(parseIf('(["a]b"])')[0]?.conditions, [{ not: false, etag: { weak: false, value: 'a]b' } }])
  })
  for (const bad of [
    '',
    '()',
    `(<${lock}>`,
    `<${lock}>`,
    `(<${lock}>) </x> (<${other}>)`,
    '(Not)',
    '(<a> junk)',
    '(["x)',
    '(<a)',
    '</x>',
    '(["a" "b"])',
  ])
    it(`refuses ${JSON.stringify(bad)} with 400`, () => {
      assert.throws(
        () => parseIf(bad),
        (e) => e instanceof DavError && e.status === 400,
      )
    })
})

describe('evaluateIf', () => {
  const run = (header: string) => evaluateIf(parseIf(header), lookup)
  it('is true when one list is true, and returns the tokens of true lists', async () => {
    assert.deepEqual(await run(`(<${other}>) (<${lock}>)`), { ok: true, tokens: [lock] })
  })
  it('is false when every list is false', async () => {
    assert.equal((await run(`(<${other}>)`)).ok, false)
  })
  it('ANDs the conditions of a list', async () => {
    assert.equal((await run(`(<${lock}> ["blob1"])`)).ok, true)
    assert.equal((await run(`(<${lock}> ["stale"])`)).ok, false)
  })
  it('does not offer the tokens of a Not condition', async () => {
    assert.deepEqual(await run(`(Not <${other}>)`), { ok: true, tokens: [] })
    assert.equal((await run(`(Not <${lock}>)`)).ok, false)
  })
  it('compares entity tags strongly', async () => {
    assert.equal((await run('(["blob1"])')).ok, true)
    assert.equal((await run('([W/"blob1"])')).ok, false)
  })
  it('lets DAV:no-lock match nothing', async () => {
    assert.equal((await run('(Not <DAV:no-lock>)')).ok, true)
    assert.equal((await run('(<DAV:no-lock>)')).ok, false)
  })
  it('evaluates a tag against its own resource', async () => {
    assert.equal((await run(`</dav/files/a/g> (<${lock}>)`)).ok, false)
    assert.equal((await run(`</dav/files/a/f> (<${lock}>)`)).ok, true)
    assert.equal((await run(`</dav/files/a/d/> (<${lock}>)`)).ok, true)
  })
  it('treats an unknown or foreign tag as a missing resource', async () => {
    assert.equal((await run(`</nowhere> (<${lock}>)`)).ok, false)
    assert.equal((await run(`</nowhere> (Not <${lock}>)`)).ok, true)
  })
  it('gives an entity tag no match on a directory', async () => {
    assert.equal((await run('</dav/files/a/d/> (["x"])')).ok, false)
  })
})
