import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId } from '@haraka/core'
import { type DavPath, davHref, parseDavPath, parseSyncToken, syncTokenUri } from '@haraka/dav'

const a = 'a1b2' as AccountId

describe('parseDavPath', () => {
  const cases: [string, DavPath][] = [
    ['/dav', { type: 'root' }],
    ['/dav/', { type: 'root' }],
    ['/dav/principals/', { type: 'principals' }],
    ['/dav/principals/a1b2/', { type: 'principal', account: a }],
    ['/dav/principals/a1b2', { type: 'principal', account: a }],
    ['/dav/calendars/a1b2/', { type: 'home', kind: 'calendar', account: a }],
    ['/dav/addressbooks/a1b2', { type: 'home', kind: 'addressbook', account: a }],
    ['/dav/calendars/a1b2/work/', { type: 'collection', kind: 'calendar', account: a, name: 'work' }],
    ['/dav/calendars/a1b2/inbox', { type: 'collection', kind: 'calendar', account: a, name: 'inbox' }],
    [
      '/dav/addressbooks/a1b2/default/x%20y.vcf',
      { type: 'object', kind: 'addressbook', account: a, collection: 'default', name: 'x y.vcf' },
    ],
    [
      '/dav/calendars/a1b2/My%20Cal/%40evt%3A1.ics',
      { type: 'object', kind: 'calendar', account: a, collection: 'My Cal', name: '@evt:1.ics' },
    ],
  ]
  for (const [path, expected] of cases)
    it(`reads ${path}`, () => {
      assert.deepEqual(parseDavPath(path), expected)
    })

  for (const path of [
    '/',
    '/davx',
    '/jmap/dav/',
    '/dav//',
    '/dav/unknown/',
    '/dav/calendars/',
    '/dav/principals/a1b2/more',
    '/dav/calendars/a1b2/c/obj.ics/',
    '/dav/calendars/a1b2/c/obj.ics/extra',
    '/dav/calendars/a1b2/a%2Fb/',
    '/dav/calendars/a1b2/../x/',
    '/dav/calendars/a1b2/./',
    '/dav/calendars/a1b2/%E0%A4%A/',
  ])
    it(`refuses ${path}`, () => {
      assert.equal(parseDavPath(path), null)
    })
})

describe('davHref', () => {
  it('ends collections in a slash and encodes segments', () => {
    assert.equal(davHref({ type: 'root' }), '/dav/')
    assert.equal(davHref({ type: 'principals' }), '/dav/principals/')
    assert.equal(davHref({ type: 'principal', account: a }), '/dav/principals/a1b2/')
    assert.equal(davHref({ type: 'home', kind: 'addressbook', account: a }), '/dav/addressbooks/a1b2/')
    assert.equal(
      davHref({ type: 'collection', kind: 'calendar', account: a, name: 'My Cal' }),
      '/dav/calendars/a1b2/My%20Cal/',
    )
    assert.equal(
      davHref({ type: 'object', kind: 'calendar', account: a, collection: 'c', name: 'a/b?.ics' }),
      '/dav/calendars/a1b2/c/a%2Fb%3F.ics',
    )
  })

  it('round-trips through parseDavPath', () => {
    const paths: DavPath[] = [
      { type: 'collection', kind: 'addressbook', account: a, name: 'ä ö#%' },
      { type: 'object', kind: 'calendar', account: a, collection: 'x', name: 'ünïcode #1.ics' },
    ]
    for (const p of paths) assert.deepEqual(parseDavPath(davHref(p)), p)
  })
})

describe('sync tokens', () => {
  it('are URIs that parse back', () => {
    assert.equal(syncTokenUri(42n), 'https://harakamail.com/ns/sync/42')
    assert.equal(parseSyncToken(syncTokenUri(0n)), 0n)
    assert.equal(parseSyncToken(syncTokenUri(2n ** 63n - 1n)), 2n ** 63n - 1n)
  })

  it('refuses foreign or malformed tokens', () => {
    for (const t of [
      'http://sabre.io/ns/sync/3',
      'https://harakamail.com/ns/sync/',
      'https://harakamail.com/ns/sync/01',
      'https://harakamail.com/ns/sync/-1',
      'https://harakamail.com/ns/sync/1x',
      `https://harakamail.com/ns/sync/${2n ** 63n}`,
    ])
      assert.equal(parseSyncToken(t), null, t)
  })
})
