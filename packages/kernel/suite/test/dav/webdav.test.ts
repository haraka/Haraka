import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { DIRECTORY_BOOK_TTL, MAX_PROPERTY_BYTES, MAX_XML_NODES } from '#dav'
import type { PrincipalId } from 'haraka/core'
import { GroupwareError } from '#groupware'
import { MAX_DEAD_PROPERTIES, MAX_DEAD_PROPERTY_BYTES, type SharingService } from '#store'
import {
  card,
  davFixture,
  davWorld,
  event,
  FIXED_NOW,
  find,
  PROPFIND,
  props,
  statuses,
  text,
  USERS,
} from './support.ts'

const AB = '/dav/addressbooks/acct-alice'
const CALS = '/dav/calendars/acct-alice'
const MKCOL_BOOK = (extra = '') =>
  `<?xml version="1.0"?><d:mkcol xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:set><d:prop><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype><d:displayname>Work</d:displayname><card:addressbook-description>Colleagues</card:addressbook-description>${extra}</d:prop></d:set></d:mkcol>`

describe('WebDAV core', () => {
  it('answers OPTIONS without credentials, with the DAV header', async () => {
    const f = davFixture()
    const res = await f.request('OPTIONS', '/dav/', { user: null })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('dav') ?? '', /addressbook/)
    assert.match(res.headers.get('allow') ?? '', /PROPFIND/)
    const allow = async (p: string) => (await f.request('OPTIONS', p, { user: null })).headers.get('allow') ?? ''
    assert.doesNotMatch(await allow(`${AB}/`), /MKCOL|PUT/)
    assert.match(await allow(`${AB}/default/`), /MKCOL/)
    assert.match(await allow(`${AB}/default/x.vcf`), /PUT/)
    assert.match(await allow('/elsewhere'), /MKCOL/)
  })

  it('refuses requests without credentials with the authenticator response', async () => {
    const f = davFixture()
    assert.equal((await f.request('PROPFIND', '/dav/', { user: null, headers: { depth: '0' } })).status, 401)
  })

  it('discovers the principal and the homes (RFC 5397, RFC 6352 §7.1)', async () => {
    const f = davFixture()
    const root = props(
      await f.multistatus(
        'PROPFIND',
        '/dav/',
        PROPFIND('d:current-user-principal', 'd:resourcetype', 'd:displayname'),
        { depth: '0' },
      ),
    )
    const r = root.get('/dav/')
    assert.equal(text(r?.get('{DAV:}current-user-principal')?.el as never, '{DAV:}href'), '/dav/principals/acct-alice/')
    assert.equal(r?.get('{DAV:}displayname')?.status, 404)
    const p = props(
      await f.multistatus(
        'PROPFIND',
        '/dav/principals/acct-alice/',
        PROPFIND(
          'd:resourcetype',
          'd:displayname',
          'card:addressbook-home-set',
          'cal:calendar-home-set',
          'cal:calendar-user-address-set',
          'd:principal-URL',
          'd:alternate-URI-set',
          'd:group-membership',
          'd:owner',
          'd:principal-collection-set',
          'cal:schedule-inbox-URL',
          'cal:schedule-outbox-URL',
        ),
        { depth: '0' },
      ),
    ).get('/dav/principals/acct-alice/')
    assert.ok(p)
    assert.ok(find(p.get('{DAV:}resourcetype')?.el as never, '{DAV:}principal'))
    assert.equal(text(p.get('{DAV:}displayname')?.el as never, '{DAV:}displayname') || 'Alice A', 'Alice A')
    assert.equal(
      text(p.get('{urn:ietf:params:xml:ns:carddav}addressbook-home-set')?.el as never, '{DAV:}href'),
      `${AB}/`,
    )
    assert.equal(text(p.get('{urn:ietf:params:xml:ns:caldav}calendar-home-set')?.el as never, '{DAV:}href'), `${CALS}/`)
    assert.equal(
      text(p.get('{urn:ietf:params:xml:ns:caldav}calendar-user-address-set')?.el as never, '{DAV:}href'),
      'mailto:alice@example.com',
    )
    assert.equal(
      text(p.get('{urn:ietf:params:xml:ns:caldav}schedule-inbox-URL')?.el as never, '{DAV:}href'),
      `${CALS}/inbox/`,
    )
    for (const [, v] of p) assert.equal(v.status, 200)
  })

  it('lists the principal collection and the root at Depth 1', async () => {
    const f = davFixture()
    const root = props(await f.multistatus('PROPFIND', '/dav', PROPFIND('d:resourcetype'), { depth: '1' }))
    assert.deepEqual([...root.keys()], ['/dav/', '/dav/principals/'])
    const ps = props(await f.multistatus('PROPFIND', '/dav/principals/', PROPFIND('d:resourcetype'), { depth: '1' }))
    assert.deepEqual([...ps.keys()], ['/dav/principals/', '/dav/principals/acct-alice/'])
  })

  it('refuses Depth: infinity and a missing Depth (RFC 4918 §9.1)', async () => {
    const f = davFixture()
    for (const headers of [{ depth: 'infinity' }, {}] as Record<string, string>[]) {
      const res = await f.request('PROPFIND', '/dav/', { headers })
      assert.equal(res.status, 403)
      assert.match(await res.text(), /propfind-finite-depth/)
    }
    assert.equal((await f.request('PROPFIND', '/dav/', { headers: { depth: '2' } })).status, 400)
  })

  it('refuses a body of more XML nodes than the parser keeps', async () => {
    const f = davFixture()
    const body = `<d:propfind xmlns:d="DAV:"><d:prop>${'<d:x/>'.repeat(MAX_XML_NODES)}</d:prop></d:propfind>`
    const res = await f.request('PROPFIND', '/dav/', { body, headers: { depth: '0' } })
    assert.equal(res.status, 400)
  })

  it("shows other users' principals read-only when the directory knows them", async () => {
    const f = davFixture({
      principalOf: async (account) => Object.values(USERS).find((u) => u.account === account) ?? null,
    })
    const p = props(
      await f.multistatus(
        'PROPFIND',
        '/dav/principals/acct-bob/',
        PROPFIND('d:displayname', 'd:current-user-privilege-set', 'cal:calendar-user-address-set'),
        { depth: '0' },
      ),
    ).get('/dav/principals/acct-bob/')
    assert.equal(p?.get('{DAV:}displayname')?.el.children[0], 'Bob')
    assert.ok(find(p?.get('{DAV:}current-user-privilege-set')?.el as never, '{DAV:}read'))
    assert.ok(!find(p?.get('{DAV:}current-user-privilege-set')?.el as never, '{DAV:}write'))
    const patch = await f.request('PROPPATCH', '/dav/principals/acct-bob/', {
      body: '<d:propertyupdate xmlns:d="DAV:"><d:set><d:prop><d:displayname>x</d:displayname></d:prop></d:set></d:propertyupdate>',
    })
    assert.equal(patch.status, 403)
    assert.equal((await f.request('PROPFIND', '/dav/principals/acct-nobody/', { headers: { depth: '0' } })).status, 404)
  })

  it('hides other accounts', async () => {
    const f = davFixture()
    for (const path of [
      '/dav/principals/acct-bob/',
      '/dav/addressbooks/acct-bob/',
      '/dav/addressbooks/acct-bob/default/x.vcf',
    ])
      assert.equal((await f.request('PROPFIND', path, { headers: { depth: '0' } })).status, 404, path)
    assert.equal((await f.request('PROPFIND', '/dav/nowhere/', { headers: { depth: '0' } })).status, 404)
  })

  it('lists the address book home with the default book', async () => {
    const f = davFixture()
    const ms = props(
      await f.multistatus(
        'PROPFIND',
        `${AB}/`,
        PROPFIND(
          'd:resourcetype',
          'd:displayname',
          'd:sync-token',
          'cs:getctag',
          'd:supported-report-set',
          'd:current-user-privilege-set',
          'card:supported-address-data',
          'card:max-resource-size',
          'card:addressbook-description',
          'd:supported-privilege-set',
        ),
        { depth: '1' },
      ),
    )
    assert.deepEqual([...ms.keys()], [`${AB}/`, `${AB}/default/`])
    const book = ms.get(`${AB}/default/`)
    assert.ok(book)
    assert.ok(find(book.get('{DAV:}resourcetype')?.el as never, '{urn:ietf:params:xml:ns:carddav}addressbook'))
    assert.equal(book.get('{DAV:}displayname')?.status, 200)
    assert.match(
      text(book.get('{DAV:}sync-token')?.el as never, '{DAV:}sync-token') ||
        (book.get('{DAV:}sync-token')?.el.children[0] as string),
      /^https:\/\/harakamail\.com\/ns\/sync\/\d+$/,
    )
    assert.ok(
      find(book.get('{DAV:}supported-report-set')?.el as never, '{urn:ietf:params:xml:ns:carddav}addressbook-query'),
    )
    assert.ok(find(book.get('{DAV:}current-user-privilege-set')?.el as never, '{DAV:}write-content'))
    assert.ok(find(book.get('{DAV:}supported-privilege-set')?.el as never, '{DAV:}bind'))
    assert.equal(
      book.get('{urn:ietf:params:xml:ns:carddav}max-resource-size')?.el.children[0],
      String(10 * 1024 * 1024),
    )
    assert.equal(book.get('{urn:ietf:params:xml:ns:carddav}addressbook-description')?.status, 404)
    const home = ms.get(`${AB}/`)
    assert.equal(home?.get('{DAV:}sync-token')?.status, 404)
  })

  it('lists the calendar home with the inbox and the virtual outbox', async () => {
    const f = davFixture()
    const ms = props(await f.multistatus('PROPFIND', `${CALS}/`, PROPFIND('d:resourcetype'), { depth: '1' }))
    assert.deepEqual([...ms.keys()].sort(), [`${CALS}/`, `${CALS}/default/`, `${CALS}/inbox/`, `${CALS}/outbox/`])
    assert.ok(
      find(
        ms.get(`${CALS}/inbox/`)?.get('{DAV:}resourcetype')?.el as never,
        '{urn:ietf:params:xml:ns:caldav}schedule-inbox',
      ),
    )
    assert.ok(
      find(
        ms.get(`${CALS}/outbox/`)?.get('{DAV:}resourcetype')?.el as never,
        '{urn:ietf:params:xml:ns:caldav}schedule-outbox',
      ),
    )
    assert.equal((await f.request('PROPFIND', `${CALS}/outbox/`, { headers: { depth: '1' } })).status, 207)
  })

  it('answers propname and allprop with include', async () => {
    const f = davFixture()
    await f.request('PUT', `${AB}/default/a.vcf`, { body: card('a', 'Ann') })
    const names = props(
      await f.multistatus('PROPFIND', `${AB}/default/a.vcf`, '<d:propfind xmlns:d="DAV:"><d:propname/></d:propfind>', {
        depth: '0',
      }),
    )
    assert.ok(names.get(`${AB}/default/a.vcf`)?.has('{DAV:}getetag'))
    const all = props(
      await f.multistatus(
        'PROPFIND',
        `${AB}/default/`,
        '<d:propfind xmlns:d="DAV:"><d:allprop/><d:include><d:sync-token/><d:getetag/></d:include></d:propfind>',
        { depth: '1' },
      ),
    )
    const book = all.get(`${AB}/default/`)
    assert.ok(book?.has('{DAV:}resourcetype'))
    assert.ok(book?.has('{DAV:}sync-token'))
    assert.ok(!book?.has('{DAV:}current-user-privilege-set'))
    assert.equal(book?.get('{DAV:}getetag')?.status, 404)
    const obj = all.get(`${AB}/default/a.vcf`)
    assert.equal(obj?.get('{DAV:}getcontenttype')?.el.children[0], 'text/vcard; charset=utf-8')
    assert.equal(obj?.get('{DAV:}getcontentlength')?.el.children[0], String(card('a', 'Ann').length))
    const empty = await f.request('PROPFIND', `${AB}/default/`, { headers: { depth: '0' } })
    assert.equal(empty.status, 207)
    for (const bad of [
      '<d:propfind xmlns:d="DAV:"><d:allprop/><d:propname/></d:propfind>',
      '<d:prop xmlns:d="DAV:"/>',
      '<d:propfind xmlns:d="DAV:"/>',
      '<d:propfind',
      '<!DOCTYPE x><x/>',
    ])
      assert.equal((await f.request('PROPFIND', `${AB}/`, { body: bad, headers: { depth: '0' } })).status, 400, bad)
  })
})

describe('objects', () => {
  it('stores bytes exactly and answers conditional requests (RFC 9110 §13)', async () => {
    const f = davFixture()
    const url = `${AB}/default/ann.vcf`
    const bytes = card('ann', 'Ann', ['ann@example.com'])
    const created = await f.request('PUT', url, {
      body: bytes,
      headers: { 'content-type': 'text/vcard; charset=utf-8', 'if-none-match': '*' },
    })
    assert.equal(created.status, 201)
    const etag = created.headers.get('etag') as string
    assert.match(etag, /^"[\w-]{22}"$/)
    const got = await f.request('GET', url)
    assert.equal(got.status, 200)
    assert.equal(await got.text(), bytes)
    assert.equal(got.headers.get('etag'), etag)
    assert.equal(got.headers.get('content-type'), 'text/vcard; charset=utf-8')
    const head = await f.request('HEAD', url)
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('content-length'), String(bytes.length))
    assert.equal(await head.text(), '')
    assert.equal((await f.request('GET', url, { headers: { 'if-none-match': etag } })).status, 304)
    assert.equal((await f.request('GET', url, { headers: { 'if-none-match': '*' } })).status, 304)
    assert.equal((await f.request('GET', url, { headers: { 'if-match': '"nope"' } })).status, 412)
    assert.equal((await f.request('PUT', url, { body: bytes, headers: { 'if-none-match': '*' } })).status, 412)
    assert.equal((await f.request('PUT', url, { body: bytes, headers: { 'if-none-match': etag } })).status, 412)
    assert.equal((await f.request('PUT', url, { body: bytes, headers: { 'if-match': '"nope", W/"x"' } })).status, 412)
    assert.equal((await f.request('PUT', url, { body: bytes, headers: { 'if-match': `W/${etag}` } })).status, 412)
    const changed = card('ann', 'Ann B')
    const updated = await f.request('PUT', url, { body: changed, headers: { 'if-match': `"x", ${etag}` } })
    assert.equal(updated.status, 204)
    assert.notEqual(updated.headers.get('etag'), etag)
    assert.equal((await f.request('PUT', url, { body: changed, headers: { 'if-match': '*' } })).status, 204)
    const otherUid = await f.request('PUT', url, { body: card('not-ann', 'Ann') })
    assert.equal(otherUid.status, 403)
    assert.match(await otherUid.text(), /no-uid-conflict.*ann\.vcf/)
    assert.equal(
      (await f.request('PUT', `${AB}/default/new.vcf`, { body: card('n', 'N'), headers: { 'if-match': '*' } })).status,
      412,
    )
    assert.equal((await f.request('PUT', url, { body: changed, headers: { 'if-match': 'garbage' } })).status, 400)
    assert.equal((await f.request('DELETE', url, { headers: { 'if-match': etag } })).status, 412)
    assert.equal(
      (await f.request('DELETE', url, { headers: { 'if-match': updated.headers.get('etag') as string } })).status,
      204,
    )
    assert.equal((await f.request('GET', url)).status, 404)
    assert.equal((await f.request('DELETE', url)).status, 404)
  })

  it('refuses what the collection cannot hold', async () => {
    const f = davFixture({ config: { limits: { max_resource_size: '100B' } } })
    const res = await f.request('PUT', `${AB}/default/big.vcf`, { body: card('big', 'x'.repeat(200)) })
    assert.equal(res.status, 403)
    assert.match(await res.text(), /max-resource-size/)
    const typed = await f.request('PUT', `${AB}/default/t.vcf`, {
      body: card('t', 'T'),
      headers: { 'content-type': 'text/calendar' },
    })
    assert.equal(typed.status, 403)
    assert.match(await typed.text(), /supported-address-data/)
    const cal = await f.request('PUT', `${CALS}/default/e.ics`, {
      body: event('e'),
      headers: { 'content-type': 'text/vcard' },
    })
    assert.equal(cal.status, 403)
    assert.match(await cal.text(), /supported-calendar-data/)
    assert.equal((await f.request('PUT', `${AB}/missing/a.vcf`, { body: card('a', 'A') })).status, 409)
    assert.equal((await f.request('PUT', `${CALS}/outbox/a.ics`, { body: event('a') })).status, 403)
    assert.equal((await f.request('PUT', `${AB}/default/`, { body: card('a', 'A') })).status, 405)
    const inbox = await f.request('PUT', `${CALS}/inbox/a.ics`, { body: event('a') })
    assert.equal(inbox.status, 403)
    assert.match(await inbox.text(), /need-privileges/)
  })

  it('names the resource holding a UID (RFC 6352 §6.3.2.1)', async () => {
    const f = davFixture()
    assert.equal((await f.request('PUT', `${AB}/default/one.vcf`, { body: card('same', 'One') })).status, 201)
    const res = await f.request('PUT', `${AB}/default/two.vcf`, { body: card('same', 'Two') })
    assert.equal(res.status, 403)
    const body = await res.text()
    assert.match(body, /no-uid-conflict/)
    assert.match(body, /\/dav\/addressbooks\/acct-alice\/default\/one\.vcf/)
  })

  it('maps parser refusals to the kind preconditions', async () => {
    for (const [code, reason, kind, expect] of [
      ['GW_INVALID_DATA', 'syntax', 'addressbook', /valid-address-data/],
      ['GW_INVALID_DATA', 'syntax', 'calendar', /valid-calendar-data/],
      ['GW_INVALID_DATA', 'uid', 'calendar', /valid-calendar-object-resource/],
      ['GW_UNSUPPORTED', undefined, 'addressbook', /supported-address-data/],
      ['GW_UNSUPPORTED', undefined, 'calendar', /supported-calendar-component/],
    ] as const) {
      const f = davFixture({
        parser: {
          parseObject() {
            throw new GroupwareError(code, 'no', reason ? { reason } : {})
          },
          parseItip() {
            throw new Error('unused')
          },
        },
      })
      const url = kind === 'addressbook' ? `${AB}/default/x.vcf` : `${CALS}/default/x.ics`
      const res = await f.request('PUT', url, { body: 'junk' })
      assert.equal(res.status, 403)
      assert.match(await res.text(), expect)
    }
  })

  it('answers 501 for writes without a parser', async () => {
    const f = davFixture({ parser: undefined })
    assert.equal((await f.request('PUT', `${AB}/default/x.vcf`, { body: card('x', 'X') })).status, 501)
  })

  it('stores calendar objects and exports collections on GET', async () => {
    const f = davFixture()
    const res = await f.request('PUT', `${CALS}/default/e.ics`, {
      body: event('e'),
      headers: { 'content-type': 'text/calendar' },
    })
    assert.equal(res.status, 201)
    const got = await f.request('GET', `${CALS}/default/e.ics`)
    assert.equal(got.headers.get('content-type'), 'text/calendar; charset=utf-8')
    assert.equal(await got.text(), event('e'))
    const zone =
      'BEGIN:VTIMEZONE\r\nTZID:Europe/Berlin\r\nBEGIN:STANDARD\r\nDTSTART:19701025T030000\r\nTZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT'
    for (const uid of ['z', 'y']) {
      const body = event(uid)
        .replace('BEGIN:VEVENT', zone)
        .replace('DTSTART:20260302T100000Z', 'DTSTART;TZID=Europe/Berlin:20260302T100000')
      assert.equal((await f.request('PUT', `${CALS}/default/${uid}.ics`, { body })).status, 201)
    }
    const coll = await f.request('GET', `${CALS}/default/`)
    assert.equal(coll.status, 200)
    const all = await coll.text()
    assert.equal(all.match(/BEGIN:VEVENT/g)?.length, 3)
    assert.equal(all.match(/BEGIN:VTIMEZONE/g)?.length, 1)
    assert.match(all, /X-WR-CALNAME:/)
    assert.equal(
      (await f.request('HEAD', `${CALS}/default/`)).headers.get('content-type'),
      'text/calendar; charset=utf-8',
    )
    await f.request('PUT', `${AB}/default/a.vcf`, { body: card('a', 'A') })
    await f.request('PUT', `${AB}/default/b.vcf`, { body: card('b', 'B') })
    assert.equal((await (await f.request('GET', `${AB}/default/`)).text()).match(/BEGIN:VCARD/g)?.length, 2)
    const outbox = await f.request('GET', `${CALS}/outbox/`)
    assert.equal(outbox.status, 405)
    assert.match(outbox.headers.get('allow') ?? '', /PROPFIND/)
    assert.equal((await f.request('GET', `${CALS}/default/none.ics`)).status, 404)
  })

  it('builds the directory book once per tenant for DIRECTORY_BOOK_TTL', async () => {
    let at = FIXED_NOW
    let lists = 0
    let down = false
    const directory = {
      enabled: () => true,
      list: async () => {
        lists++
        if (down) throw new Error('directory down')
        return [
          {
            id: 'p-bob' as PrincipalId,
            kind: 'individual' as const,
            name: 'bob',
            displayName: 'Bob',
            emails: ['bob@example.com'],
          },
        ]
      },
    }
    const f = davFixture({ directory, now: () => at })
    const listing = async () => [
      ...props(await f.multistatus('PROPFIND', `${AB}/directory/`, PROPFIND('d:getetag'), { depth: '1' })).keys(),
    ]
    assert.deepEqual(await listing(), [`${AB}/directory/`, `${AB}/directory/p-bob.vcf`])
    await listing()
    assert.equal(lists, 1)
    at += DIRECTORY_BOOK_TTL
    await listing()
    assert.equal(lists, 2)
    at += DIRECTORY_BOOK_TTL
    down = true
    assert.equal((await f.request('PROPFIND', `${AB}/directory/`, { headers: { depth: '0' } })).status, 500)
    down = false
    await listing()
    assert.equal(lists, 4)
  })

  it("lists the user's shared accounts once for a principal's proxy properties", async () => {
    const world = davWorld()
    let listings = 0
    const sharing = world.sharing as { accounts: SharingService['accounts'] }
    const accounts = sharing.accounts.bind(world.sharing)
    sharing.accounts = async (...args) => {
      listings++
      return accounts(...args)
    }
    const f = davFixture({ world })
    const body = `<d:propfind xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/"><d:prop><d:group-membership/><cs:calendar-proxy-read-for/><cs:calendar-proxy-write-for/></d:prop></d:propfind>`
    assert.equal(
      (await f.request('PROPFIND', '/dav/principals/acct-alice/', { body, headers: { depth: '0' } })).status,
      207,
    )
    assert.equal(listings, 1)
  })

  it('streams a collection GET page by page', async () => {
    const world = davWorld()
    let pages = 0
    const sharing = world.sharing as { openGroupware: SharingService['openGroupware'] }
    const open = sharing.openGroupware.bind(world.sharing)
    sharing.openGroupware = async (...args) => {
      const view = await open(...args)
      return {
        ...view,
        async *get(collection, names, fields, signal) {
          for await (const page of view.get(collection, names, fields, signal))
            for (const o of page) {
              pages++
              yield [o]
            }
        },
      }
    }
    const f = davFixture({ world })
    for (const uid of ['a', 'b', 'c']) await f.request('PUT', `${CALS}/default/${uid}.ics`, { body: event(uid) })
    pages = 0
    const res = await f.request('GET', `${CALS}/default/`)
    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    await reader.read()
    assert.ok(pages < 3, `${pages} pages read before the first chunk`)
    await reader.cancel()
  })

  it('answers PROPFIND Depth 1 with at most max_results members, then a 507', async () => {
    const f = davFixture({ config: { limits: { max_results: '2' } } })
    for (const uid of ['a', 'b', 'c']) await f.request('PUT', `${CALS}/default/${uid}.ics`, { body: event(uid) })
    const ms = await f.multistatus('PROPFIND', `${CALS}/default/`, PROPFIND('d:getetag'), { depth: '1' })
    assert.equal([...props(ms).keys()].filter((h) => h.endsWith('.ics')).length, 2)
    assert.equal(statuses(ms).get(`${CALS}/default/`), 507)
    assert.match(JSON.stringify(ms), /number-of-matches-within-limits/)
  })

  it('moves and copies objects within the home (RFC 4918 §9.8, §9.9)', async () => {
    const f = davFixture()
    await f.request('MKCOL', `${AB}/work/`)
    await f.request('PUT', `${AB}/default/m.vcf`, { body: card('m', 'Mover') })
    const dest = (p: string) => ({ destination: `http://dav.test${p}` })
    const moved = await f.request('MOVE', `${AB}/default/m.vcf`, { headers: dest(`${AB}/work/m.vcf`) })
    assert.equal(moved.status, 201)
    assert.equal((await f.request('GET', `${AB}/default/m.vcf`)).status, 404)
    assert.equal(await (await f.request('GET', `${AB}/work/m.vcf`)).text(), card('m', 'Mover'))
    const copied = await f.request('COPY', `${AB}/work/m.vcf`, { headers: dest(`${AB}/default/m.vcf`) })
    assert.equal(copied.status, 201)
    assert.equal(
      (await f.request('COPY', `${AB}/work/m.vcf`, { headers: { ...dest(`${AB}/default/m.vcf`), overwrite: 'F' } }))
        .status,
      412,
    )
    assert.equal((await f.request('COPY', `${AB}/work/m.vcf`, { headers: dest(`${AB}/default/m.vcf`) })).status, 204)
    // a second copy in the same book would hold the UID twice
    const conflict = await f.request('COPY', `${AB}/work/m.vcf`, { headers: dest(`${AB}/work/m2.vcf`) })
    assert.equal(conflict.status, 403)
    await f.request('PUT', `${AB}/work/o.vcf`, { body: card('o', 'Other') })
    assert.equal(
      (await f.request('MOVE', `${AB}/work/o.vcf`, { headers: { ...dest(`${AB}/default/m.vcf`), overwrite: 'F' } }))
        .status,
      412,
    )
    // a replacement must keep the UID (RFC 6352 §6.3.2.1)
    const other = await f.request('MOVE', `${AB}/work/o.vcf`, {
      headers: { ...dest(`${AB}/default/m.vcf`), overwrite: 'T' },
    })
    assert.equal(other.status, 403)
    assert.match(await other.text(), /no-uid-conflict/)
    await f.request('PUT', `${AB}/default/m2.vcf`, { body: card('m2', 'M2') })
    await f.request('DELETE', `${AB}/work/m.vcf`)
    assert.equal((await f.request('MOVE', `${AB}/default/m.vcf`, { headers: dest(`${AB}/work/m.vcf`) })).status, 201)
    await f.request('COPY', `${AB}/work/m.vcf`, { headers: dest(`${AB}/default/m.vcf`) })
    assert.equal(
      (await f.request('MOVE', `${AB}/work/m.vcf`, { headers: { ...dest(`${AB}/default/m.vcf`), overwrite: 'T' } }))
        .status,
      204,
    )
    await f.request('COPY', `${AB}/default/m.vcf`, { headers: dest(`${AB}/work/m.vcf`) })
    assert.equal(
      (
        await f.request('MOVE', `${AB}/work/m.vcf`, {
          headers: { destination: 'http://elsewhere.test/dav/addressbooks/acct-alice/default/z.vcf' },
        })
      ).status,
      502,
    )
    assert.equal(
      (await f.request('MOVE', `${AB}/work/m.vcf`, { headers: dest('/dav/addressbooks/acct-bob/default/z.vcf') }))
        .status,
      // alice knows nothing in bob's account: it is absent for her
      404,
    )
    assert.equal((await f.request('MOVE', `${AB}/work/m.vcf`, { headers: dest(`${CALS}/default/z.ics`) })).status, 403)
    assert.equal((await f.request('MOVE', `${AB}/work/m.vcf`, { headers: dest(`${AB}/work/m.vcf`) })).status, 403)
    assert.equal((await f.request('MOVE', `${AB}/work/m.vcf`, { headers: dest(`${AB}/nobook/m.vcf`) })).status, 409)
    assert.equal(
      (await f.request('MOVE', `${AB}/work/m.vcf`, { headers: { ...dest(`${AB}/default/q.vcf`), overwrite: 'X' } }))
        .status,
      400,
    )
    assert.equal((await f.request('MOVE', `${AB}/work/m.vcf`)).status, 400)
    assert.equal((await f.request('MOVE', `${AB}/work/m.vcf`, { headers: { destination: 'http://[bad' } })).status, 400)
    assert.equal((await f.request('MOVE', `${AB}/work/`, { headers: dest(`${AB}/other/`) })).status, 403)
    assert.equal(
      (await f.request('MOVE', `${AB}/work/gone.vcf`, { headers: dest(`${AB}/default/gone.vcf`) })).status,
      404,
    )
    const noParser = davFixture({ parser: undefined, world: f.world })
    assert.equal(
      (await noParser.request('COPY', `${AB}/work/m.vcf`, { headers: dest(`${AB}/default/c.vcf`) })).status,
      501,
    )
  })
})

describe('collections', () => {
  it('creates an address book with extended MKCOL (RFC 5689) and reads its properties back', async () => {
    const f = davFixture()
    const res = await f.request('MKCOL', `${AB}/work/`, { body: MKCOL_BOOK('<x:color xmlns:x="urn:x">blue</x:color>') })
    assert.equal(res.status, 201)
    const p = props(
      await f.multistatus(
        'PROPFIND',
        `${AB}/work/`,
        '<d:propfind xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><d:displayname/><card:addressbook-description/><x:color xmlns:x="urn:x"/><x:none xmlns:x="urn:x"/></d:prop></d:propfind>',
        { depth: '0' },
      ),
    ).get(`${AB}/work/`)
    assert.equal(p?.get('{DAV:}displayname')?.el.children[0], 'Work')
    assert.equal(p?.get('{urn:ietf:params:xml:ns:carddav}addressbook-description')?.el.children[0], 'Colleagues')
    assert.equal(p?.get('{urn:x}color')?.el.children[0], 'blue')
    assert.equal(p?.get('{urn:x}none')?.status, 404)
    assert.equal((await f.request('MKCOL', `${AB}/work/`, { body: MKCOL_BOOK() })).status, 405)
  })

  it('refuses a wrong resourcetype or a protected property with a mkcol-response', async () => {
    const f = davFixture()
    const wrong = await f.request('MKCOL', `${AB}/cal/`, {
      body: '<d:mkcol xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav"><d:set><d:prop><d:resourcetype><d:collection/><cal:calendar/></d:resourcetype><d:displayname>x</d:displayname></d:prop></d:set></d:mkcol>',
    })
    assert.equal(wrong.status, 403)
    const body = await wrong.text()
    assert.match(body, /mkcol-response/)
    assert.match(body, /valid-resourcetype/)
    assert.match(body, /424 Failed Dependency/)
    const prot = await f.request('MKCOL', `${AB}/p/`, { body: MKCOL_BOOK('<d:getetag>x</d:getetag>') })
    assert.equal(prot.status, 403)
    assert.match(await prot.text(), /cannot-modify-protected-property/)
    assert.equal((await f.request('PROPFIND', `${AB}/p/`, { headers: { depth: '0' } })).status, 404)
  })

  it('creates a calendar with extended MKCOL in the calendar home', async () => {
    const f = davFixture()
    const res = await f.request('MKCOL', `${CALS}/work/`, {
      body: '<d:mkcol xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:i="http://apple.com/ns/ical/"><d:set><d:prop><d:resourcetype><d:collection/><cal:calendar/></d:resourcetype><cal:calendar-description>W</cal:calendar-description><i:calendar-color>#FF0000FF</i:calendar-color><i:calendar-order>3</i:calendar-order></d:prop></d:set></d:mkcol>',
    })
    assert.equal(res.status, 201)
    const p = props(
      await f.multistatus(
        'PROPFIND',
        `${CALS}/work/`,
        '<d:propfind xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav" xmlns:i="http://apple.com/ns/ical/"><d:prop><cal:calendar-description/><i:calendar-color/><i:calendar-order/></d:prop></d:propfind>',
        { depth: '0' },
      ),
    ).get(`${CALS}/work/`)
    assert.equal(p?.get('{urn:ietf:params:xml:ns:caldav}calendar-description')?.el.children[0], 'W')
    assert.equal(p?.get('{http://apple.com/ns/ical/}calendar-color')?.el.children[0], '#FF0000FF')
    assert.equal(p?.get('{http://apple.com/ns/ical/}calendar-order')?.el.children[0], '3')
  })

  it('creates a collection of the home kind with a plain MKCOL and refuses the rest', async () => {
    const f = davFixture()
    assert.equal((await f.request('MKCOL', `${AB}/plain/`)).status, 201)
    assert.equal((await f.request('MKCOL', `${AB}/x/`, { body: '<d:propfind xmlns:d="DAV:"/>' })).status, 415)
    assert.equal((await f.request('MKCOL', `${AB}/x/`, { body: 'not xml' })).status, 415)
    assert.equal((await f.request('MKCOL', `${AB}/`)).status, 405)
    assert.equal((await f.request('MKCOL', `${AB}/plain/sub`)).status, 403)
    assert.equal((await f.request('MKCOL', `${AB}/none/sub`)).status, 409)
    assert.equal((await f.request('MKCOL', '/dav/principals/')).status, 405)
    assert.equal((await f.request('MKCOL', `${CALS}/outbox/`)).status, 405)
  })

  it('patches collection properties atomically (RFC 4918 §9.2)', async () => {
    const f = davFixture()
    const update = (body: string) =>
      f.multistatus(
        'PROPPATCH',
        `${AB}/default/`,
        `<d:propertyupdate xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:x="urn:x">${body}</d:propertyupdate>`,
      )
    const ok = props(
      await update(
        '<d:set><d:prop><d:displayname>Mine</d:displayname><card:addressbook-description>D</card:addressbook-description><x:a>1</x:a></d:prop></d:set>',
      ),
    )
    for (const [, v] of ok.get(`${AB}/default/`) ?? []) assert.equal(v.status, 200)
    const failed = props(
      await update('<d:set><d:prop><d:displayname>Other</d:displayname><d:getetag>x</d:getetag></d:prop></d:set>'),
    ).get(`${AB}/default/`)
    assert.equal(failed?.get('{DAV:}displayname')?.status, 424)
    assert.equal(failed?.get('{DAV:}getetag')?.status, 403)
    await update('<d:remove><d:prop><x:a/><card:addressbook-description/><d:displayname/></d:prop></d:remove>')
    const p = props(
      await f.multistatus(
        'PROPFIND',
        `${AB}/default/`,
        PROPFIND('d:displayname', 'card:addressbook-description', 'x:a xmlns:x="urn:x"'),
        { depth: '0' },
      ),
    ).get(`${AB}/default/`)
    assert.equal(p?.get('{DAV:}displayname')?.el.children[0], 'default')
    assert.equal(p?.get('{urn:ietf:params:xml:ns:carddav}addressbook-description')?.status, 404)
    assert.equal(p?.get('{urn:x}a')?.status, 404)
    const cal = props(
      await f.multistatus(
        'PROPPATCH',
        `${CALS}/default/`,
        '<d:propertyupdate xmlns:d="DAV:" xmlns:i="http://apple.com/ns/ical/"><d:remove><d:prop><i:calendar-color/><i:calendar-order/></d:prop></d:remove></d:propertyupdate>',
      ),
    ).get(`${CALS}/default/`)
    for (const [, v] of cal ?? []) assert.equal(v.status, 200)
  })

  it('refuses a new collection named like a mount (shared-…)', async () => {
    const f = davFixture()
    const cal = await f.request('MKCALENDAR', `${CALS}/shared-bob-work/`)
    assert.equal(cal.status, 403)
    assert.match(await cal.text(), /calendar-collection-location-ok/)
    assert.equal((await f.request('MKCOL', `${AB}/shared-bob-work/`)).status, 403)
    assert.equal((await f.request('MKCALENDAR', `${CALS}/sharedwork/`)).status, 201)
  })

  it('refuses live text over MAX_PROPERTY_BYTES, and dead properties past the store limit per property', async () => {
    const f = davFixture()
    const update = (body: string) =>
      f.multistatus(
        'PROPPATCH',
        `${AB}/default/`,
        `<d:propertyupdate xmlns:d="DAV:" xmlns:x="urn:x"><d:set><d:prop>${body}</d:prop></d:set></d:propertyupdate>`,
      )
    const big = 'a'.repeat(MAX_PROPERTY_BYTES)
    const sized = props(await update(`<d:displayname>${big}</d:displayname><x:a>1</x:a>`)).get(`${AB}/default/`)
    assert.equal(sized?.get('{DAV:}displayname')?.status, 507)
    assert.equal(sized?.get('{urn:x}a')?.status, 424)
    assert.equal(
      props(await update(`<x:big>${big}</x:big>`))
        .get(`${AB}/default/`)
        ?.get('{urn:x}big')?.status,
      200,
    )
    const dead = (from: number, n: number) =>
      Array.from({ length: n }, (_, i) => `<x:p${from + i}>v</x:p${from + i}>`).join('')
    const over = props(await update(`<d:displayname>Mine</d:displayname>${dead(0, MAX_DEAD_PROPERTIES)}`)).get(
      `${AB}/default/`,
    )
    assert.equal(over?.get('{urn:x}p0')?.status, 507)
    assert.equal(over?.get('{DAV:}displayname')?.status, 424)
    const huge = props(await update(`<x:huge>${'a'.repeat(MAX_DEAD_PROPERTY_BYTES)}</x:huge>`)).get(`${AB}/default/`)
    assert.equal(huge?.get('{urn:x}huge')?.status, 507)
    const mkcol = await f.request('MKCOL', `${AB}/many/`, {
      body: `<d:mkcol xmlns:d="DAV:" xmlns:x="urn:x"><d:set><d:prop>${dead(0, MAX_DEAD_PROPERTIES + 1)}</d:prop></d:set></d:mkcol>`,
    })
    assert.equal(mkcol.status, 507)
  })

  it('answers 403 per property on objects, homes and principals', async () => {
    const f = davFixture()
    await f.request('PUT', `${AB}/default/a.vcf`, { body: card('a', 'A') })
    const body =
      '<d:propertyupdate xmlns:d="DAV:"><d:set><d:prop><d:displayname>x</d:displayname></d:prop></d:set></d:propertyupdate>'
    const obj = props(await f.multistatus('PROPPATCH', `${AB}/default/a.vcf`, body))
    assert.equal(obj.get(`${AB}/default/a.vcf`)?.get('{DAV:}displayname')?.status, 403)
    const home = props(await f.multistatus('PROPPATCH', `${AB}/`, body))
    assert.equal(home.get(`${AB}/`)?.get('{DAV:}displayname')?.status, 403)
    const principal = await f.request('PROPPATCH', '/dav/principals/acct-alice/', { body })
    assert.equal(principal.status, 403)
    assert.match(await principal.text(), /need-privileges/)
    assert.equal((await f.request('PROPPATCH', `${AB}/none/`, { body })).status, 404)
    assert.equal((await f.request('PROPPATCH', `${AB}/default/`, { body: '<d:propfind xmlns:d="DAV:"/>' })).status, 400)
    assert.equal(
      (
        await f.request('PROPPATCH', `${AB}/default/`, {
          body: '<d:propertyupdate xmlns:d="DAV:"><d:bogus/></d:propertyupdate>',
        })
      ).status,
      400,
    )
  })

  it('deletes collections but not homes, the inbox or the outbox', async () => {
    const f = davFixture()
    await f.request('MKCOL', `${AB}/gone/`)
    await f.request('PUT', `${AB}/gone/a.vcf`, { body: card('a', 'A') })
    assert.equal((await f.request('DELETE', `${AB}/gone/`, { headers: { 'if-match': '"x"' } })).status, 412)
    assert.equal((await f.request('DELETE', `${AB}/gone/`)).status, 204)
    assert.equal((await f.request('PROPFIND', `${AB}/gone/`, { headers: { depth: '0' } })).status, 404)
    assert.equal((await f.request('DELETE', `${AB}/`)).status, 403)
    assert.equal((await f.request('DELETE', `${CALS}/outbox/`)).status, 403)
    assert.equal((await f.request('DELETE', `${CALS}/inbox/`)).status, 403)
  })

  it('refuses unknown methods and REPORTs a resource does not support', async () => {
    const f = davFixture()
    const res = await f.request('LOCK', `${AB}/default/`)
    assert.equal(res.status, 405)
    assert.match(res.headers.get('allow') ?? '', /REPORT/)
    const unsupported = await f.request('REPORT', `${AB}/`, {
      body: '<d:sync-collection xmlns:d="DAV:"><d:sync-token/></d:sync-collection>',
    })
    assert.equal(unsupported.status, 403)
    assert.match(await unsupported.text(), /supported-report/)
    assert.equal(
      (await f.request('REPORT', `${AB}/default/`, { body: '<d:expand-property xmlns:d="DAV:"/>' })).status,
      403,
    )
    assert.equal((await f.request('REPORT', `${AB}/default/`)).status, 400)
    assert.equal(
      (await f.request('REPORT', `${AB}/none/`, { body: '<d:sync-collection xmlns:d="DAV:"/>' })).status,
      404,
    )
  })
})

describe('sync-collection (RFC 6578)', () => {
  const SYNC = (token = '', limit = '') =>
    `<d:sync-collection xmlns:d="DAV:"><d:sync-token>${token}</d:sync-token><d:sync-level>1</d:sync-level>${limit}<d:prop><d:getetag/></d:prop></d:sync-collection>`
  const tokenOf = (ms: Parameters<typeof props>[0]) => text(ms, '{DAV:}sync-token')

  it('reports members, then changes and removals since a token', async () => {
    const f = davFixture()
    for (const n of ['a', 'b', 'c'])
      await f.request('PUT', `${AB}/default/${n}.vcf`, { body: card(n, n.toUpperCase()) })
    const first = await f.multistatus('REPORT', `${AB}/default/`, SYNC())
    assert.deepEqual(
      [...props(first).keys()],
      ['a', 'b', 'c'].map((n) => `${AB}/default/${n}.vcf`),
    )
    const t1 = tokenOf(first)
    assert.equal(
      (await f.multistatus('REPORT', `${AB}/default/`, SYNC(t1))).children.filter(
        (c) => typeof c !== 'string' && c.name === '{DAV:}response',
      ).length,
      0,
    )
    await f.request('DELETE', `${AB}/default/b.vcf`)
    await f.request('PUT', `${AB}/default/c.vcf`, { body: card('c', 'C2') })
    const second = await f.multistatus('REPORT', `${AB}/default/`, SYNC(t1))
    assert.equal(statuses(second).get(`${AB}/default/b.vcf`), 404)
    assert.equal(props(second).get(`${AB}/default/c.vcf`)?.get('{DAV:}getetag')?.status, 200)
    assert.notEqual(tokenOf(second), t1)
  })

  it('truncates at the client limit with a 507 for the collection (RFC 6578 §3.6)', async () => {
    const f = davFixture()
    for (const n of ['a', 'b', 'c']) await f.request('PUT', `${AB}/default/${n}.vcf`, { body: card(n, n) })
    const page = await f.multistatus(
      'REPORT',
      `${AB}/default/`,
      SYNC('', '<d:limit><d:nresults>2</d:nresults></d:limit>'),
    )
    assert.equal(statuses(page).get(`${AB}/default/`), 507)
    assert.equal(props(page).size, 3)
    const rest = await f.multistatus('REPORT', `${AB}/default/`, SYNC(tokenOf(page)))
    assert.deepEqual([...props(rest).keys()], [`${AB}/default/c.vcf`])
  })

  it('refuses foreign, future and malformed tokens', async () => {
    const f = davFixture()
    for (const token of ['urn:x', 'https://harakamail.com/ns/sync/999999']) {
      const res = await f.request('REPORT', `${AB}/default/`, { body: SYNC(token) })
      assert.equal(res.status, 403, token)
      assert.match(await res.text(), /valid-sync-token/)
    }
    assert.equal(
      (await f.request('REPORT', `${AB}/default/`, { body: SYNC('', '<d:limit><d:nresults>0</d:nresults></d:limit>') }))
        .status,
      400,
    )
    assert.equal(
      (
        await f.request('REPORT', `${AB}/default/`, {
          body: '<d:sync-collection xmlns:d="DAV:"><d:sync-token/><d:sync-level>2</d:sync-level></d:sync-collection>',
        })
      ).status,
      400,
    )
    assert.equal(
      (await f.request('REPORT', `${AB}/default/`, { body: '<d:sync-collection xmlns:d="DAV:"/>' })).status,
      207,
    )
  })
})

describe('logging', () => {
  it('tags every request line with its dav session id', async () => {
    const f = davFixture()
    await f.request('PROPFIND', '/dav/', { headers: { depth: '0' } })
    await f.request('GET', `${AB}/default/none.vcf`)
    assert.ok(f.lines.length >= 2)
    for (const line of f.lines) assert.match(line, /\[dav-[0-9a-f]{12}\]/)
  })
})
