import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId, Grantee } from 'haraka/core'
import { MAX_SEARCH_CRITERIA, parseXml, textOf } from '#dav'
import type { VisibleCollection } from '#store'
import { email, ics, sharingServer, type SharingServer } from './sharing-server.ts'
import { find, props, statuses, text } from './support.ts'

const CAL = '/dav/calendars'
const ICS = { 'content-type': 'text/calendar' }
const P = '/dav/principals'
const NS = 'xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/" xmlns:c="urn:ietf:params:xml:ns:caldav"'
const propfind = (...p: string[]) => `<d:propfind ${NS}><d:prop>${p.join('')}</d:prop></d:propfind>`
const members = (...hrefs: string[]) =>
  `<d:propertyupdate ${NS}><d:set><d:prop><d:group-member-set>${hrefs.map((h) => `<d:href>${h}</d:href>`).join('')}</d:group-member-set></d:prop></d:set></d:propertyupdate>`
const hrefsIn = (el: ReturnType<typeof parseXml> | undefined) =>
  (el?.children ?? []).flatMap((c) =>
    typeof c !== 'string' && c.name === '{DAV:}href' ? [text(c, '') || String(c.children[0])] : [],
  )

let x: SharingServer
before(async () => {
  x = await sharingServer()
})
after(() => x?.stop())

const prop = async (who: Parameters<SharingServer['dav']>[0], path: string, name: string, p: string) => {
  const ms = await x.multistatus(who, 'PROPFIND', path, propfind(p), { depth: '0' })
  return [...props(ms).values()][0]?.get(name)
}

describe('calendar-proxy delegation', () => {
  it('lists the proxy groups of a principal and sets delegates by PROPPATCH of group-member-set', async () => {
    const ms = await x.multistatus('alice', 'PROPFIND', `${P}/alice/`, propfind('<d:resourcetype/>'), { depth: '1' })
    assert.deepEqual(
      [...props(ms).keys()],
      [`${P}/alice/`, `${P}/alice/calendar-proxy-read/`, `${P}/alice/calendar-proxy-write/`],
    )
    assert.ok(find([...props(ms).values()][0]?.get('{DAV:}resourcetype')?.el as never, '{DAV:}collection'))
    assert.ok(find(ms, '{http://calendarserver.org/ns/}calendar-proxy-write'))
    const set = await x.dav('alice', 'PROPPATCH', `${P}/alice/calendar-proxy-write/`, members(`${P}/bob/`))
    assert.equal(set.status, 207)
    assert.match(await set.text(), /200 OK/)
    const write = await prop(
      'alice',
      `${P}/alice/calendar-proxy-write/`,
      '{DAV:}group-member-set',
      '<d:group-member-set/>',
    )
    assert.deepEqual(hrefsIn(write?.el), [`${P}/bob/`])
    const { shares } = await x.sharing.accountShares(await x.actor('alice'), 'alice' as AccountId)
    assert.deepEqual(shares.find((s) => s.grantee === 'bob')?.rights, { calendar: 'lrswite012' })
  })

  it('shows the delegate whom it acts for, with names through expand-property, and lets it write', async () => {
    const forWrite = await prop(
      'bob',
      `${P}/bob/`,
      '{http://calendarserver.org/ns/}calendar-proxy-write-for',
      '<cs:calendar-proxy-write-for/>',
    )
    assert.deepEqual(hrefsIn(forWrite?.el), [`${P}/alice/`])
    const groups = await prop('bob', `${P}/bob/`, '{DAV:}group-membership', '<d:group-membership/>')
    assert.deepEqual(hrefsIn(groups?.el), [`${P}/alice/calendar-proxy-write/`])
    const report = await x.multistatus(
      'bob',
      'REPORT',
      `${P}/bob/`,
      `<d:expand-property ${NS}><d:property name="calendar-proxy-write-for" namespace="http://calendarserver.org/ns/"><d:property name="displayname"/><d:property name="calendar-user-address-set" namespace="urn:ietf:params:xml:ns:caldav"/></d:property></d:expand-property>`,
      { depth: '0' },
    )
    assert.equal(text(report, '{DAV:}displayname'), 'Alice')
    assert.match(JSON.stringify(report), /mailto:alice@t1.example/)
    const put = await x.dav('bob', 'PUT', `${CAL}/alice/default/by-bob.ics`, ics('by-bob'), ICS)
    assert.equal(put.status, 201)
  })

  it('answers principal-match for self with the proxy groups, and lets the delegate ask free/busy as the owner', async () => {
    const match = await x.multistatus(
      'bob',
      'REPORT',
      `${P}/`,
      `<d:principal-match ${NS}><d:self/><d:prop><d:displayname/></d:prop></d:principal-match>`,
    )
    assert.deepEqual([...props(match).keys()], [`${P}/bob/`, `${P}/alice/calendar-proxy-write/`])
    assert.equal(
      (
        await x.dav(
          'bob',
          'REPORT',
          `${P}/`,
          `<d:principal-match ${NS}><d:principal-property><d:owner/></d:principal-property></d:principal-match>`,
        )
      ).status,
      501,
    )
    const fb = (organizer: string) =>
      [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//t//EN',
        'METHOD:REQUEST',
        'BEGIN:VFREEBUSY',
        'UID:fb',
        'DTSTAMP:20260101T000000Z',
        'DTSTART:20260601T000000Z',
        'DTEND:20260602T000000Z',
        `ORGANIZER:mailto:${organizer}`,
        `ATTENDEE:mailto:${email('alice')}`,
        'END:VFREEBUSY',
        'END:VCALENDAR',
        '',
      ].join('\r\n')
    const asOwner = await x.dav('bob', 'POST', `${CAL}/alice/outbox/`, fb(email('alice')), ICS)
    assert.equal(asOwner.status, 200)
    assert.match(await asOwner.text(), /2\.0;Success/)
    assert.equal((await x.dav('bob', 'POST', `${CAL}/alice/outbox/`, fb(email('bob')), ICS)).status, 403)
    assert.equal((await x.dav('carol', 'POST', `${CAL}/alice/outbox/`, fb(email('alice')), ICS)).status, 404)
    assert.equal(
      (
        await x.dav(
          'bob',
          'REPORT',
          `${P}/`,
          `<d:principal-property-search ${NS}><d:property-search><d:prop><d:displayname/></d:prop><d:match>a</d:match></d:property-search></d:principal-property-search>`,
          { depth: '1' },
        )
      ).status,
      400,
    )
  })

  it('moves a delegate between groups and removes it, keeping the other kinds of its share', async () => {
    await x.share('alice', 'bob' as Grantee, { calendar: 'lrswite012', addressbook: 'lr' })
    assert.equal(
      (await x.dav('alice', 'PROPPATCH', `${P}/alice/calendar-proxy-read/`, members(`mailto:${email('bob')}`))).status,
      207,
    )
    let { shares } = await x.sharing.accountShares(await x.actor('alice'), 'alice' as AccountId)
    assert.deepEqual(shares.find((s) => s.grantee === 'bob')?.rights, { calendar: 'lrs0', addressbook: 'lr' })
    const read = await prop(
      'bob',
      `${P}/bob/`,
      '{http://calendarserver.org/ns/}calendar-proxy-read-for',
      '<cs:calendar-proxy-read-for/>',
    )
    assert.deepEqual(hrefsIn(read?.el), [`${P}/alice/`])
    assert.equal((await x.dav('alice', 'PROPPATCH', `${P}/alice/calendar-proxy-read/`, members())).status, 207)
    ;({ shares } = await x.sharing.accountShares(await x.actor('alice'), 'alice' as AccountId))
    assert.deepEqual(shares.find((s) => s.grantee === 'bob')?.rights, { addressbook: 'lr' })
    await x.share('alice', 'bob' as Grantee, null)
    await x.dav('alice', 'PROPPATCH', `${P}/alice/calendar-proxy-write/`, members(`${P}/bob/`))
    await x.dav('alice', 'PROPPATCH', `${P}/alice/calendar-proxy-write/`, members())
    ;({ shares } = await x.sharing.accountShares(await x.actor('alice'), 'alice' as AccountId))
    assert.equal(
      shares.find((s) => s.grantee === 'bob'),
      undefined,
    )
  })

  it('refuses others the members and the change, unknown and foreign members, and other properties', async () => {
    const theirs = await prop(
      'bob',
      `${P}/alice/calendar-proxy-write/`,
      '{DAV:}group-member-set',
      '<d:group-member-set/>',
    )
    assert.equal(theirs?.status, 403)
    const patch = await x.dav('bob', 'PROPPATCH', `${P}/alice/calendar-proxy-write/`, members(`${P}/bob/`))
    assert.equal(patch.status, 403)
    assert.match(await patch.text(), /need-privileges/)
    for (const who of ['mailto:nobody@t1.example', `mailto:${email('dave')}`, `${P}/alice/`, `${P}/anyone/`]) {
      const res = await x.dav('alice', 'PROPPATCH', `${P}/alice/calendar-proxy-write/`, members(who))
      assert.equal(res.status, 207, who)
      assert.match(await res.text(), /403 Forbidden/, who)
    }
    const other = await x.dav(
      'alice',
      'PROPPATCH',
      `${P}/alice/calendar-proxy-write/`,
      `<d:propertyupdate ${NS}><d:set><d:prop><d:displayname>x</d:displayname></d:prop></d:set></d:propertyupdate>`,
    )
    assert.match(await other.text(), /403 Forbidden/)
    assert.equal(
      (
        await x.dav('alice', 'PROPFIND', `${P}/nobody/calendar-proxy-read/`, propfind('<d:displayname/>'), {
          depth: '0',
        })
      ).status,
      404,
    )
  })
})

const shareBody = (who: string, access: string) =>
  `<d:share-resource xmlns:d="DAV:"><d:sharee><d:href>${who}</d:href><d:share-access><d:${access}/></d:share-access></d:sharee></d:share-resource>`
const SHARING = { 'content-type': 'application/davsharing+xml' }

describe('sharing a collection', () => {
  before(async () => {
    assert.equal((await x.dav('alice', 'MKCALENDAR', `${CAL}/alice/team/`)).status, 201)
    assert.equal(
      (await x.dav('alice', 'PUT', `${CAL}/alice/team/t1.ics`, ics('t1', { alarm: 'owner' }), ICS)).status,
      201,
    )
  })

  it('shares instantly with draft-pot share-resource: a mount in the sharee home, invite and ACL for the owner', async () => {
    const res = await x.dav(
      'alice',
      'POST',
      `${CAL}/alice/team/`,
      shareBody(`mailto:${email('bob')}`, 'read-write'),
      SHARING,
    )
    assert.equal(res.status, 200)
    const home = await x.multistatus(
      'bob',
      'PROPFIND',
      `${CAL}/bob/`,
      propfind('<d:resourcetype/>', '<d:share-access/>', '<cs:shared-url/>'),
      { depth: '1' },
    )
    const mount = props(home).get(`${CAL}/bob/shared-alice-team/`)
    assert.ok(mount, 'mounted')
    assert.ok(find(mount.get('{DAV:}resourcetype')?.el as never, '{http://calendarserver.org/ns/}shared'))
    assert.ok(find(mount.get('{DAV:}share-access')?.el as never, '{DAV:}read-write'))
    assert.equal(
      text(mount.get('{http://calendarserver.org/ns/}shared-url')?.el as never, '{DAV:}href'),
      `${CAL}/alice/team/`,
    )
    const owner = await x.multistatus(
      'alice',
      'PROPFIND',
      `${CAL}/alice/team/`,
      propfind(
        '<d:invite/>',
        '<cs:invite/>',
        '<d:acl/>',
        '<d:share-access/>',
        '<d:resourcetype/>',
        '<cs:allowed-sharing-modes/>',
      ),
      { depth: '0' },
    )
    const p = [...props(owner).values()][0] as Map<string, { status: number; el: ReturnType<typeof parseXml> }>
    const invite = p.get('{DAV:}invite')?.el as ReturnType<typeof parseXml>
    assert.equal(text(invite, '{DAV:}href'), `mailto:${email('bob')}`)
    assert.ok(find(invite, '{DAV:}invite-accepted'))
    assert.ok(find(find(invite, '{DAV:}share-access') as never, '{DAV:}read-write'))
    const cs = p.get('{http://calendarserver.org/ns/}invite')?.el as ReturnType<typeof parseXml>
    assert.equal(text(find(cs, '{http://calendarserver.org/ns/}user') as never, '{DAV:}href'), `mailto:${email('bob')}`)
    assert.equal(
      text(find(cs, '{http://calendarserver.org/ns/}user') as never, '{http://calendarserver.org/ns/}common-name'),
      'Bob',
    )
    assert.ok(find(cs, '{http://calendarserver.org/ns/}read-write'))
    const acl = p.get('{DAV:}acl')?.el as ReturnType<typeof parseXml>
    assert.match(JSON.stringify(acl), /\/dav\/principals\/bob\/.*write-content/)
    assert.ok(find(p.get('{DAV:}share-access')?.el as never, '{DAV:}shared-owner'))
    assert.ok(find(p.get('{DAV:}resourcetype')?.el as never, '{http://calendarserver.org/ns/}shared-owner'))
    assert.ok(
      find(
        p.get('{http://calendarserver.org/ns/}allowed-sharing-modes')?.el as never,
        '{http://calendarserver.org/ns/}can-be-shared',
      ),
    )
    const events = await x.sharing.shareEvents(await x.actor('bob'))
    assert.ok(events.some((e) => e.name === 'team' && e.newRights?.includes('w')))
  })

  it("names the owner's resource holding a UID when a sharee writes by the owner URL", async () => {
    const res = await x.dav('bob', 'PUT', `${CAL}/alice/team/again.ics`, ics('t1'), ICS)
    assert.equal(res.status, 403)
    assert.match(await res.text(), /no-uid-conflict.*\/dav\/calendars\/alice\/team\/t1\.ics/s)
  })

  it('works through the mount with the owner URL hrefs kept apart: GET, multiget, sync', async () => {
    const get = await x.dav('bob', 'GET', `${CAL}/bob/shared-alice-team/t1.ics`)
    assert.equal(get.status, 200)
    const body = await get.text()
    assert.match(body, /UID:t1/)
    // the owner's alarm is the owner's
    assert.doesNotMatch(body, /VALARM/)
    const multi = await x.multistatus(
      'bob',
      'REPORT',
      `${CAL}/bob/shared-alice-team/`,
      `<c:calendar-multiget ${NS}><d:prop><d:getetag/></d:prop><d:href>${CAL}/bob/shared-alice-team/t1.ics</d:href><d:href>${CAL}/bob/shared-alice-team/none.ics</d:href></c:calendar-multiget>`,
    )
    assert.equal(props(multi).get(`${CAL}/bob/shared-alice-team/t1.ics`)?.get('{DAV:}getetag')?.status, 200)
    assert.equal(statuses(multi).get(`${CAL}/bob/shared-alice-team/none.ics`), 404)
    const sync = await x.multistatus(
      'bob',
      'REPORT',
      `${CAL}/bob/shared-alice-team/`,
      `<d:sync-collection ${NS}><d:sync-token/><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`,
    )
    assert.ok(props(sync).has(`${CAL}/bob/shared-alice-team/t1.ics`))
    const token = text(sync, '{DAV:}sync-token')
    // invariant 7: the owner's change reaches the sharee's sync
    assert.equal((await x.dav('alice', 'PUT', `${CAL}/alice/team/t2.ics`, ics('t2'), ICS)).status, 201)
    const next = await x.multistatus(
      'bob',
      'REPORT',
      `${CAL}/bob/shared-alice-team/`,
      `<d:sync-collection ${NS}><d:sync-token>${token}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`,
    )
    assert.deepEqual([...props(next).keys()], [`${CAL}/bob/shared-alice-team/t2.ics`])
  })

  it('keeps alarms and TRANSP per user and writes the rest into the owner event', async () => {
    const mine = ics('t1', { alarm: 'bobs' }).replace('END:VEVENT', 'TRANSP:TRANSPARENT\r\nEND:VEVENT')
    const put = await x.dav('bob', 'PUT', `${CAL}/bob/shared-alice-team/t1.ics`, mine, ICS)
    assert.equal(put.status, 204)
    const bobs = await x.dav('bob', 'GET', `${CAL}/alice/team/t1.ics`)
    const bobText = await bobs.text()
    assert.match(bobText, /DESCRIPTION:bobs/)
    assert.match(bobText, /TRANSP:TRANSPARENT/)
    assert.doesNotMatch(bobText, /DESCRIPTION:owner/)
    const alices = await x.dav('alice', 'GET', `${CAL}/alice/team/t1.ics`)
    const aliceText = await alices.text()
    assert.match(aliceText, /DESCRIPTION:owner/)
    assert.doesNotMatch(aliceText, /bobs|TRANSPARENT/)
    assert.notEqual(bobs.headers.get('etag'), alices.headers.get('etag'))
    // a content change with the sharee's ETag: the summary for everyone, the alarm stays the sharee's
    const change = await x.dav(
      'bob',
      'PUT',
      `${CAL}/alice/team/t1.ics`,
      mine.replace('SUMMARY:Meeting', 'SUMMARY:Moved'),
      {
        ...ICS,
        'if-match': bobs.headers.get('etag') as string,
      },
    )
    assert.equal(change.status, 204)
    assert.equal(change.headers.get('etag'), null)
    const after = await (await x.dav('alice', 'GET', `${CAL}/alice/team/t1.ics`)).text()
    assert.match(after, /SUMMARY:Moved/)
    assert.match(after, /DESCRIPTION:owner/)
    assert.doesNotMatch(after, /bobs/)
    assert.equal(
      (await x.dav('bob', 'PUT', `${CAL}/alice/team/t1.ics`, mine, { ...ICS, 'if-match': '"stale"' })).status,
      412,
    )
  })

  it('refuses sharing without `a`, with unknown or foreign sharees, and removes with no-access or CS:share remove', async () => {
    const denied = await x.dav(
      'bob',
      'POST',
      `${CAL}/bob/shared-alice-team/`,
      shareBody(`mailto:${email('carol')}`, 'read'),
      SHARING,
    )
    assert.equal(denied.status, 403)
    assert.match(await denied.text(), /need-privileges/)
    for (const who of [`mailto:${email('dave')}`, 'mailto:nobody@t1.example', `${P}/alice/`])
      assert.equal(
        (await x.dav('alice', 'POST', `${CAL}/alice/team/`, shareBody(who, 'read'), SHARING)).status,
        403,
        who,
      )
    assert.equal(
      (
        await x.dav(
          'alice',
          'POST',
          `${CAL}/alice/team/`,
          '<d:share-resource xmlns:d="DAV:"><d:sharee><d:href>x</d:href><d:share-access><d:all/></d:share-access></d:sharee></d:share-resource>',
          SHARING,
        )
      ).status,
      400,
    )
    assert.equal(
      (await x.dav('alice', 'POST', `${CAL}/alice/team/`, '<d:nonsense xmlns:d="DAV:"/>', SHARING)).status,
      400,
    )
    assert.equal((await x.dav('alice', 'POST', `${CAL}/alice/team/`, '<d:broken', SHARING)).status, 400)
    // Apple: CS:share sets carol read, then removes her
    const cs = (op: string) => `<cs:share ${NS}>${op}</cs:share>`
    assert.equal(
      (
        await x.dav(
          'alice',
          'POST',
          `${CAL}/alice/team/`,
          cs(`<cs:set><d:href>mailto:${email('carol')}</d:href><cs:summary>Team</cs:summary><cs:read/></cs:set>`),
          { 'content-type': 'text/xml' },
        )
      ).status,
      200,
    )
    assert.equal((await x.dav('carol', 'GET', `${CAL}/carol/shared-alice-team/t1.ics`)).status, 200)
    assert.equal(
      (await x.dav('carol', 'PUT', `${CAL}/carol/shared-alice-team/t1.ics`, ics('t1', { summary: 'no' }), ICS)).status,
      403,
    )
    assert.equal(
      (
        await x.dav(
          'alice',
          'POST',
          `${CAL}/alice/team/`,
          cs(`<cs:remove><d:href>mailto:${email('carol')}</d:href></cs:remove>`),
        )
      ).status,
      200,
    )
    assert.equal((await x.dav('carol', 'GET', `${CAL}/carol/shared-alice-team/t1.ics`)).status, 404)
    assert.equal((await x.dav('carol', 'GET', `${CAL}/alice/team/t1.ics`)).status, 404)
    // the scheduling inbox and the home are not shareable; the outbox POST stays free-busy
    assert.equal(
      (await x.dav('alice', 'POST', `${CAL}/alice/inbox/`, shareBody(`mailto:${email('carol')}`, 'read'), SHARING))
        .status,
      403,
    )
  })

  it('unsubscribes when the sharee deletes its mount; the owner URL still answers', async () => {
    assert.equal((await x.dav('bob', 'DELETE', `${CAL}/bob/shared-alice-team/`)).status, 204)
    assert.equal(
      (await x.dav('bob', 'PROPFIND', `${CAL}/bob/shared-alice-team/`, propfind('<d:displayname/>'), { depth: '0' }))
        .status,
      404,
    )
    assert.equal((await x.dav('bob', 'GET', `${CAL}/alice/team/t1.ics`)).status, 200)
    assert.equal((await x.dav('alice', 'GET', `${CAL}/alice/team/t1.ics`)).status, 200)
    // no-access removes the grant
    assert.equal(
      (await x.dav('alice', 'POST', `${CAL}/alice/team/`, shareBody(`${P}/bob/`, 'no-access'), SHARING)).status,
      200,
    )
    assert.equal((await x.dav('bob', 'GET', `${CAL}/alice/team/t1.ics`)).status, 404)
  })
})

describe('unknown is missing (invariant 2)', () => {
  it('answers a collection and object the user knows nothing of byte for byte as missing ones', async () => {
    assert.equal((await x.dav('alice', 'MKCALENDAR', `${CAL}/alice/secret/`)).status, 201)
    assert.equal((await x.dav('alice', 'PUT', `${CAL}/alice/secret/s.ics`, ics('s'), ICS)).status, 201)
    const pairs: [string, string, string][] = [
      ['PROPFIND', `${CAL}/alice/secret/`, `${CAL}/alice/missing/`],
      ['GET', `${CAL}/alice/secret/s.ics`, `${CAL}/alice/missing/s.ics`],
      ['PROPFIND', `${CAL}/alice/`, `${CAL}/nobody/`],
      ['DELETE', `${CAL}/alice/secret/`, `${CAL}/alice/missing/`],
    ]
    for (const who of ['bob', 'dave'] as const)
      for (const [method, real, missing] of pairs) {
        const a = await x.dav(who, method, real, method === 'PROPFIND' ? propfind('<d:displayname/>') : undefined, {
          depth: '0',
        })
        const b = await x.dav(who, method, missing, method === 'PROPFIND' ? propfind('<d:displayname/>') : undefined, {
          depth: '0',
        })
        assert.equal(a.status, 404, `${who} ${method} ${real}`)
        assert.deepEqual([b.status, await b.text()], [a.status, await a.text()])
      }
  })
})

describe('the directory address book', () => {
  it("lists the user's tenant in a read-only book of its own home", async () => {
    const home = await x.multistatus(
      'bob',
      'PROPFIND',
      '/dav/addressbooks/bob/',
      propfind('<d:current-user-privilege-set/>'),
      { depth: '1' },
    )
    const book = props(home).get('/dav/addressbooks/bob/directory/')
    assert.ok(book)
    assert.doesNotMatch(JSON.stringify(book.get('{DAV:}current-user-privilege-set')?.el), /write-content|bind/)
    const all = await x.multistatus(
      'bob',
      'REPORT',
      '/dav/addressbooks/bob/directory/',
      `<card:addressbook-query xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><card:address-data/></d:prop></card:addressbook-query>`,
      { depth: '1' },
    )
    const cards = [...props(all).values()].map((p) =>
      textOf(p.get('{urn:ietf:params:xml:ns:carddav}address-data')?.el as never),
    )
    const joined = JSON.stringify(cards)
    assert.match(joined, /FN:Alice/)
    assert.match(joined, /KIND:group/)
    assert.match(joined, /MEMBER:mailto:bob@t1.example/)
    assert.doesNotMatch(joined, /dave/)
    const get = await x.dav('bob', 'GET', '/dav/addressbooks/bob/directory/alice.vcf')
    assert.equal(get.status, 200)
    assert.match(await get.text(), /EMAIL:alice@t1.example/)
    assert.equal(
      (
        await x.dav(
          'bob',
          'PUT',
          '/dav/addressbooks/bob/directory/x.vcf',
          'BEGIN:VCARD\r\nVERSION:4.0\r\nUID:x\r\nFN:X\r\nEND:VCARD\r\n',
          { 'content-type': 'text/vcard' },
        )
      ).status,
      403,
    )
    assert.equal((await x.dav('bob', 'DELETE', '/dav/addressbooks/bob/directory/alice.vcf')).status, 403)
    assert.equal((await x.dav('bob', 'DELETE', '/dav/addressbooks/bob/directory/')).status, 403)
    // dave's tenant has dave alone
    const daves = await x.multistatus(
      'dave',
      'PROPFIND',
      '/dav/addressbooks/dave/directory/',
      propfind('<d:getetag/>'),
      { depth: '1' },
    )
    assert.deepEqual([...props(daves).keys()].sort(), [
      '/dav/addressbooks/dave/directory/',
      '/dav/addressbooks/dave/directory/dave.vcf',
    ])
  })

  it('syncs fully, then reports no change for the current token and asks for a full sync otherwise', async () => {
    const sync = (token: string) =>
      x.dav(
        'bob',
        'REPORT',
        '/dav/addressbooks/bob/directory/',
        `<d:sync-collection xmlns:d="DAV:"><d:sync-token>${token}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`,
      )
    const first = parseXml(await (await sync('')).text())
    assert.ok(props(first).has('/dav/addressbooks/bob/directory/carol.vcf'))
    const token = text(first, '{DAV:}sync-token')
    const again = parseXml(await (await sync(token)).text())
    assert.equal(props(again).size, 0)
    const old = await sync('https://harakamail.com/ns/sync/1')
    assert.equal(old.status, 403)
    assert.match(await old.text(), /valid-sync-token/)
  })
})

describe('sharing edges', () => {
  it('shares with a group and with anyone, shows them in DAV:acl and the invites, and cuts a sharee grant to its rights', async () => {
    assert.equal((await x.dav('alice', 'MKCALENDAR', `${CAL}/alice/wide/`)).status, 201)
    const post = (who: Parameters<SharingServer['dav']>[0], href: string, access = 'read') =>
      x.dav(who, 'POST', `${CAL}/alice/wide/`, shareBody(href, access), SHARING)
    assert.equal((await post('alice', `${P}/$team/`)).status, 200)
    assert.equal((await post('alice', `${P}/anyone/`)).status, 200)
    assert.equal((await post('alice', 'http://[broken')).status, 403)
    await x.grant('alice', 'calendar', 'wide', 'carol' as Grantee, 'lrsa')
    // carol holds `lrsa`: her read-write grant to bob holds only what she has
    assert.equal((await post('carol', `mailto:${email('bob')}`, 'read-write')).status, 200)
    await x.grant('alice', 'calendar', 'wide', 'erin' as Grantee, 'l')
    const ms = await x.multistatus(
      'alice',
      'PROPFIND',
      `${CAL}/alice/wide/`,
      propfind('<d:acl/>', '<d:invite/>', '<d:share-resource-uri/>'),
      { depth: '0' },
    )
    const p = [...props(ms).values()][0] as Map<string, { status: number; el: ReturnType<typeof parseXml> }>
    const acl = JSON.stringify(p.get('{DAV:}acl')?.el)
    assert.match(acl, /authenticated/)
    assert.match(acl, /%24team/)
    const invite = JSON.stringify(p.get('{DAV:}invite')?.el)
    assert.match(invite, /principals\/anyone/)
    assert.doesNotMatch(invite, /erin/)
    assert.equal(p.get('{DAV:}share-resource-uri')?.status, 404)
    const bobs = await x.sharing.openGroupware(await x.actor('alice'), 'alice' as AccountId)
    const wide = await bobs.collectionByName('calendar', 'wide')
    assert.equal((wide as VisibleCollection | null)?.acl?.find((e) => e.identifier === 'bob')?.rights, 'lrs0')
  })

  it('shares an address book with its presets', async () => {
    const res = await x.dav(
      'alice',
      'POST',
      '/dav/addressbooks/alice/default/',
      shareBody(`mailto:${email('bob')}`, 'read-write'),
      SHARING,
    )
    assert.equal(res.status, 200)
    const view = await x.sharing.openGroupware(await x.actor('alice'), 'alice' as AccountId)
    assert.equal(
      ((await view.collectionByName('addressbook', 'default')) as VisibleCollection | null)?.acl?.find(
        (e) => e.identifier === 'bob',
      )?.rights,
      'lrwite',
    )
    assert.equal(
      (
        await x.dav('bob', 'MOVE', '/dav/addressbooks/bob/default/x.vcf', undefined, {
          destination: '/dav/addressbooks/bob/directory/x.vcf',
        })
      ).status,
      404,
    )
  })

  it('expands hrefs it cannot resolve as 404s, passes missing properties through and stops at depth three', async () => {
    const report = await x.multistatus(
      'bob',
      'REPORT',
      `${P}/bob/`,
      `<d:expand-property ${NS}><d:property name="alternate-URI-set"><d:property name="displayname"/></d:property><d:property name="getetag"/><d:property name="resourcetype"><d:property name="displayname"/></d:property><d:property name="principal-URL"><d:property name="principal-URL"><d:property name="principal-URL"><d:property name="principal-URL"><d:property name="displayname"/></d:property></d:property></d:property></d:property></d:expand-property>`,
      { depth: '0' },
    )
    const json = JSON.stringify(report)
    assert.match(json, /404 Not Found/)
    assert.ok(find(report, '{DAV:}getetag'))
    assert.ok(find(report, '{DAV:}principal'))
    const deepest = json.split('principal-URL').length
    assert.ok(deepest >= 8, String(deepest))
  })
})

describe('finding people (RFC 3744 §9.4, calendarserver-principal-search)', () => {
  it('lists the searchable properties and finds principals of the tenant by name or address', async () => {
    const set = await x.dav('bob', 'REPORT', `${P}/`, `<d:principal-search-property-set xmlns:d="DAV:"/>`, {
      depth: '0',
    })
    assert.equal(set.status, 200)
    assert.match(await set.text(), /calendar-user-address-set/)
    const search = (body: string) => x.multistatus('bob', 'REPORT', `${P}/`, body, { depth: '0' })
    const any = await search(
      `<d:principal-property-search ${NS} test="anyof"><d:property-search><d:prop><d:displayname/></d:prop><d:match>ali</d:match></d:property-search><d:property-search><d:prop><c:calendar-user-address-set/></d:prop><d:match>carol@</d:match></d:property-search><d:prop><d:displayname/><cs:email-address-set/></d:prop></d:principal-property-search>`,
    )
    assert.deepEqual([...props(any).keys()].sort(), [`${P}/alice/`, `${P}/carol/`])
    assert.equal(text(any, '{http://calendarserver.org/ns/}email-address'), email('alice'))
    const all = await search(
      `<d:principal-property-search ${NS}><d:property-search><d:prop><d:displayname/></d:prop><d:match>ali</d:match></d:property-search><d:property-search><d:prop><c:calendar-user-address-set/></d:prop><d:match>carol@</d:match></d:property-search></d:principal-property-search>`,
    )
    assert.equal(props(all).size, 0)
    const apple = await search(
      `<cs:calendarserver-principal-search ${NS} context="user"><cs:search-token>da</cs:search-token><cs:limit><cs:nresults>5</cs:nresults></cs:limit><d:prop><d:displayname/></d:prop></cs:calendarserver-principal-search>`,
    )
    // dave is in another tenant
    assert.equal(props(apple).size, 0)
    const erin = await search(
      `<cs:calendarserver-principal-search ${NS}><cs:search-token>erin</cs:search-token><d:prop><d:displayname/></d:prop></cs:calendarserver-principal-search>`,
    )
    assert.deepEqual([...props(erin).keys()], [`${P}/erin/`])
    // groups have no calendars: the pickers find people only
    const team = await search(
      `<cs:calendarserver-principal-search ${NS}><cs:search-token>team</cs:search-token><d:prop><d:displayname/></d:prop></cs:calendarserver-principal-search>`,
    )
    assert.equal(props(team).size, 0)
    assert.equal(
      (await x.dav('bob', 'REPORT', `${P}/`, `<d:principal-property-search xmlns:d="DAV:"/>`, { depth: '0' })).status,
      400,
    )
  })

  it('refuses more search criteria than MAX_SEARCH_CRITERIA', async () => {
    const report = (body: string) => x.dav('bob', 'REPORT', `${P}/`, body, { depth: '0' })
    const tokens = (n: number) => '<cs:search-token>a</cs:search-token>'.repeat(n)
    const apple = (n: number) =>
      `<cs:calendarserver-principal-search ${NS}>${tokens(n)}</cs:calendarserver-principal-search>`
    assert.equal((await report(apple(MAX_SEARCH_CRITERIA))).status, 207)
    assert.equal((await report(apple(MAX_SEARCH_CRITERIA + 1))).status, 400)
    const criterion = '<d:property-search><d:prop><d:displayname/></d:prop><d:match>a</d:match></d:property-search>'
    const rfc = `<d:principal-property-search ${NS}>${criterion.repeat(MAX_SEARCH_CRITERIA + 1)}</d:principal-property-search>`
    assert.equal((await report(rfc)).status, 400)
  })
})

describe('sharing notifications (caldav-sharing notification collection)', () => {
  it('lists a share and a revocation as invite notifications, syncs them and dismisses one by DELETE', async () => {
    const url = await prop(
      'carol',
      `${P}/carol/`,
      '{http://calendarserver.org/ns/}notification-URL',
      '<cs:notification-URL/>',
    )
    assert.equal(text(url?.el as never, '{DAV:}href'), `${CAL}/carol/notification/`)
    assert.equal(
      (await prop('bob', `${P}/carol/`, '{http://calendarserver.org/ns/}notification-URL', '<cs:notification-URL/>'))
        ?.status,
      404,
    )
    for (const old of [...(await x.sharing.shareEvents(await x.actor('carol')))].map((e) => e.id))
      await x.sharing.dismissShareEvents(await x.actor('carol'), [old])
    assert.equal((await x.dav('alice', 'MKCALENDAR', `${CAL}/alice/notes/`)).status, 201)
    await x.dav('alice', 'POST', `${CAL}/alice/notes/`, shareBody(`mailto:${email('carol')}`, 'read-write'), SHARING)
    await x.dav('alice', 'POST', `${CAL}/alice/notes/`, shareBody(`mailto:${email('carol')}`, 'no-access'), SHARING)
    const ms = await x.multistatus(
      'carol',
      'PROPFIND',
      `${CAL}/carol/notification/`,
      propfind('<d:resourcetype/>', '<cs:notificationtype/>', '<d:getetag/>', '<d:sync-token/>'),
      { depth: '1' },
    )
    const hrefs = [...props(ms).keys()]
    assert.equal(hrefs.length, 3)
    assert.ok(find(ms, '{http://calendarserver.org/ns/}notification'))
    const bodies = await Promise.all(hrefs.slice(1).map(async (h) => (await x.dav('carol', 'GET', h)).text()))
    assert.ok(
      bodies.some(
        (b) => /invite-accepted/.test(b) && /read-write/.test(b) && /\/dav\/calendars\/alice\/notes</.test(b),
      ),
    )
    assert.ok(bodies.some((b) => /invite-deleted/.test(b)))
    const sync = (token: string) =>
      x.dav(
        'carol',
        'REPORT',
        `${CAL}/carol/notification/`,
        `<d:sync-collection xmlns:d="DAV:"><d:sync-token>${token}</d:sync-token><d:prop><d:getetag/></d:prop></d:sync-collection>`,
      )
    const first = parseXml(await (await sync('')).text())
    assert.equal(props(first).size, 2)
    const token = text(first, '{DAV:}sync-token')
    assert.equal(props(parseXml(await (await sync(token)).text())).size, 0)
    assert.equal((await x.dav('carol', 'DELETE', hrefs[1] as string)).status, 204)
    assert.equal((await sync(token)).status, 403)
    assert.equal((await x.dav('carol', 'GET', hrefs[1] as string)).status, 404)
    assert.equal((await x.dav('carol', 'PUT', `${CAL}/carol/notification/x.xml`, '<x/>')).status, 403)
    assert.equal(
      (await x.dav('bob', 'PROPFIND', `${CAL}/carol/notification/`, propfind('<d:resourcetype/>'), { depth: '0' }))
        .status,
      404,
    )
    const all = await x.dav('carol', 'PROPFIND', `${CAL}/carol/notification/`, undefined, { depth: '0' })
    assert.match(await all.text(), /Notifications/)
    // a live share of an address book: its notification names the type and, for calendars, the components
    await x.dav(
      'alice',
      'POST',
      '/dav/addressbooks/alice/default/',
      shareBody(`mailto:${email('carol')}`, 'read'),
      SHARING,
    )
    await x.dav('alice', 'POST', `${CAL}/alice/notes/`, shareBody(`mailto:${email('carol')}`, 'read'), SHARING)
    const now = await x.multistatus(
      'carol',
      'PROPFIND',
      `${CAL}/carol/notification/`,
      propfind(
        '<cs:notificationtype/>',
        '<d:getcontenttype/>',
        '<d:owner/>',
        '<d:current-user-privilege-set/>',
        '<d:displayname/>',
        '<d:nonsense/>',
      ),
      { depth: '1' },
    )
    const json = JSON.stringify(now)
    assert.match(json, /"shared-type":"addressbook"/)
    assert.match(json, /unbind/)
    const live = await Promise.all(
      [...props(now).keys()].slice(1).map(async (h) => (await x.dav('carol', 'GET', h)).text()),
    )
    assert.ok(live.some((b) => /comp name="VEVENT"/.test(b)))
    assert.equal((await x.dav('carol', 'HEAD', [...props(now).keys()][1] as string)).status, 200)
    assert.equal(
      (await x.dav('carol', 'REPORT', `${CAL}/carol/notification/`, `<c:calendar-query ${NS}/>`)).status,
      403,
    )
    const synced = await x.dav(
      'carol',
      'REPORT',
      `${CAL}/carol/notification/`,
      '<d:sync-collection xmlns:d="DAV:"><d:sync-token/></d:sync-collection>',
    )
    assert.match(await synced.text(), /getetag/)
  })
})

describe("Apple's invite-reply (caldav-sharing)", () => {
  it('declines by unsubscribing and accepts by subscribing, answering the mount in CS:shared-as', async () => {
    assert.equal((await x.dav('alice', 'MKCALENDAR', `${CAL}/alice/replies/`)).status, 201)
    await x.dav('alice', 'POST', `${CAL}/alice/replies/`, shareBody(`mailto:${email('carol')}`, 'read'), SHARING)
    const reply = (answer: string, host = `${CAL}/alice/replies/`) =>
      x.dav(
        'carol',
        'POST',
        `${CAL}/carol/`,
        `<cs:invite-reply ${NS}><d:href>mailto:${email('carol')}</d:href><cs:${answer}/><cs:hosturl><d:href>${host}</d:href></cs:hosturl><cs:in-reply-to>x</cs:in-reply-to></cs:invite-reply>`,
        { 'content-type': 'text/xml' },
      )
    assert.equal((await reply('invite-declined')).status, 200)
    assert.equal(
      (
        await x.dav('carol', 'PROPFIND', `${CAL}/carol/shared-alice-replies/`, propfind('<d:displayname/>'), {
          depth: '0',
        })
      ).status,
      404,
    )
    const ok = await reply('invite-accepted')
    assert.equal(ok.status, 200)
    assert.equal(text(parseXml(await ok.text()), '{DAV:}href'), `${CAL}/carol/shared-alice-replies`)
    assert.equal(
      (
        await x.dav('carol', 'PROPFIND', `${CAL}/carol/shared-alice-replies/`, propfind('<d:displayname/>'), {
          depth: '0',
        })
      ).status,
      207,
    )
    assert.equal((await reply('invite-accepted', `${CAL}/carol/default/`)).status, 403)
    assert.equal((await reply('invite-accepted', `${CAL}/alice/nothing/`)).status, 404)
    assert.equal((await reply('invite-accepted', 'http://[x')).status, 400)
    assert.equal((await x.dav('carol', 'POST', `${CAL}/carol/`, '<x', { 'content-type': 'text/xml' })).status, 400)
    assert.equal(
      (await x.dav('carol', 'POST', `${CAL}/carol/`, '<d:x xmlns:d="DAV:"/>', { 'content-type': 'text/xml' })).status,
      400,
    )
  })
})

describe('sharing details', () => {
  it("hides another principal's delegations, refuses unknown principal URLs, shows CS:invite only with `a`", async () => {
    const theirs = await x.multistatus(
      'bob',
      'PROPFIND',
      `${P}/alice/`,
      propfind('<cs:calendar-proxy-write-for/>', '<d:group-membership/>'),
      { depth: '0' },
    )
    for (const p of [...props(theirs).values()][0]?.values() ?? []) assert.deepEqual(p.el.children, [])
    assert.equal((await x.dav('alice', 'MKCALENDAR', `${CAL}/alice/details/`)).status, 201)
    const share = (body: string) =>
      x.dav('alice', 'POST', `${CAL}/alice/details/`, body, { 'content-type': 'text/xml' })
    assert.equal((await share(shareBody(`${P}/nobody/`, 'read'))).status, 403)
    assert.equal(
      (
        await share(
          `<cs:share ${NS}><cs:set><d:href>mailto:${email('carol')}</d:href><cs:read-write/></cs:set></cs:share>`,
        )
      ).status,
      200,
    )
    assert.equal((await x.dav('carol', 'PUT', `${CAL}/alice/details/c.ics`, ics('c'), ICS)).status, 201)
    const invite = await prop('carol', `${CAL}/alice/details/`, '{http://calendarserver.org/ns/}invite', '<cs:invite/>')
    assert.equal(invite?.status, 403)
    const noMatch = await x.dav(
      'bob',
      'REPORT',
      `${P}/`,
      `<d:principal-property-search ${NS}><d:property-search><d:prop><d:displayname/></d:prop></d:property-search></d:principal-property-search>`,
      { depth: '0' },
    )
    assert.equal(noMatch.status, 400)
  })

  it('leaves mailbox shares out of the notifications and answers each notification alone', async () => {
    const erin = await x.actor('erin')
    await x.sharing.dismissShareEvents(
      erin,
      (await x.sharing.shareEvents(erin)).map((e) => e.id),
    )
    const alice = await x.actor('alice')
    const mail = await x.sharing.openMail(alice, 'alice' as AccountId)
    const inbox = (await mail.mailboxes()).find((m) => m.name === 'INBOX')
    await mail.setAcl(inbox?.id as never, { identifier: 'erin', rights: 'lr' })
    assert.ok((await x.sharing.shareEvents(await x.actor('erin'))).some((e) => e.kind === 'mailbox'))
    const none = await x.multistatus('erin', 'PROPFIND', `${CAL}/erin/notification/`, propfind('<cs:getctag/>'), {
      depth: '1',
    })
    assert.equal(props(none).size, 1)
    assert.match(JSON.stringify(none), /harakamail\.com\/ns\/sync/)
    await x.dav('alice', 'POST', `${CAL}/alice/details/`, shareBody(`mailto:${email('erin')}`, 'read'), SHARING)
    const list = await x.multistatus('erin', 'PROPFIND', `${CAL}/erin/notification/`, propfind('<d:getetag/>'), {
      depth: '1',
    })
    const one = [...props(list).keys()][1] as string
    const alone = await x.multistatus('erin', 'PROPFIND', one, propfind('<d:getetag/>', '<cs:getctag/>'), {
      depth: '0',
    })
    assert.deepEqual([...props(alone).keys()], [one])
    const sync = await x.dav(
      'erin',
      'REPORT',
      `${CAL}/erin/notification/`,
      '<d:sync-collection xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:sync-collection>',
    )
    assert.equal(sync.status, 207)
  })
})

describe("a sharee's own calendar properties, as Apple Calendar sets them", () => {
  const APPLE = `<A:propertyupdate xmlns:A="DAV:"><A:set><A:prop><B:calendar-color xmlns:B="http://apple.com/ns/ical/" symbolic-color="custom">#FF2968FF</B:calendar-color><B:calendar-order xmlns:B="http://apple.com/ns/ical/">3</B:calendar-order><A:displayname>Team (mine)</A:displayname><B:refreshrate xmlns:B="http://apple.com/ns/ical/">PT5M</B:refreshrate></A:prop></A:set></A:propertyupdate>`
  const READ = propfind(
    '<d:displayname/>',
    '<a:calendar-color xmlns:a="http://apple.com/ns/ical/"/>',
    '<a:calendar-order xmlns:a="http://apple.com/ns/ical/"/>',
    '<a:refreshrate xmlns:a="http://apple.com/ns/ical/"/>',
  )
  const values = async (who: Parameters<SharingServer['dav']>[0], url: string) => {
    const ms = await x.multistatus(who, 'PROPFIND', url, READ, { depth: '0' })
    const p = [...props(ms).values()][0] as Map<string, { status: number; el: ReturnType<typeof parseXml> }>
    return [...p.entries()]
      .filter(([, v]) => v.status === 200)
      .map(([k, v]) => [k.replace(/^\{[^}]*\}/, ''), textOf(v.el)])
  }

  it('stores a reader’s colour, order, name and dead properties for it alone, and refuses owner-level ones per property', async () => {
    assert.equal((await x.dav('alice', 'MKCALENDAR', `${CAL}/alice/apple/`)).status, 201)
    await x.dav(
      'alice',
      'PROPPATCH',
      `${CAL}/alice/apple/`,
      `<d:propertyupdate ${NS}><d:set><d:prop><d:displayname>Apple</d:displayname></d:prop></d:set></d:propertyupdate>`,
    )
    for (const who of ['bob', 'carol'])
      assert.equal(
        (await x.dav('alice', 'POST', `${CAL}/alice/apple/`, shareBody(`mailto:${email(who)}`, 'read'), SHARING))
          .status,
        200,
      )
    const set = await x.dav('bob', 'PROPPATCH', `${CAL}/bob/shared-alice-apple/`, APPLE)
    assert.equal(set.status, 207)
    const text207 = await set.text()
    assert.equal(text207.match(/200 OK/g)?.length, 1)
    assert.doesNotMatch(text207, /403|424/)
    assert.deepEqual(await values('bob', `${CAL}/bob/shared-alice-apple/`), [
      ['displayname', 'Team (mine)'],
      ['calendar-color', '#FF2968FF'],
      ['calendar-order', '3'],
      ['refreshrate', 'PT5M'],
    ])
    assert.deepEqual(await values('alice', `${CAL}/alice/apple/`), [
      ['displayname', 'Apple'],
      ['calendar-order', '0'],
    ])
    assert.deepEqual(await values('carol', `${CAL}/alice/apple/`), [
      ['displayname', 'Apple'],
      ['calendar-order', '0'],
    ])
    // an owner-level property in the same request: it is refused, the rest fails with it (RFC 4918 §9.2)
    const mixed = await x.dav(
      'bob',
      'PROPPATCH',
      `${CAL}/bob/shared-alice-apple/`,
      `<d:propertyupdate ${NS}><d:set><d:prop><d:displayname>Again</d:displayname><c:calendar-description>owner's</c:calendar-description></d:prop></d:set></d:propertyupdate>`,
    )
    assert.equal(mixed.status, 207)
    const ms = parseXml(await mixed.text())
    const got = [...props(ms).values()][0] as Map<string, { status: number }>
    assert.equal(got.get('{DAV:}displayname')?.status, 424)
    assert.equal(got.get('{urn:ietf:params:xml:ns:caldav}calendar-description')?.status, 403)
    assert.ok(find(ms, '{DAV:}need-privileges'))
    assert.equal((await values('bob', `${CAL}/bob/shared-alice-apple/`))[0]?.[1], 'Team (mine)')
    // removing its dead property leaves the owner's (none here)
    const removed = await x.dav(
      'bob',
      'PROPPATCH',
      `${CAL}/bob/shared-alice-apple/`,
      `<d:propertyupdate ${NS}><d:remove><d:prop><a:refreshrate xmlns:a="http://apple.com/ns/ical/"/></d:prop></d:remove></d:propertyupdate>`,
    )
    assert.equal(removed.status, 207)
    assert.equal((await values('bob', `${CAL}/bob/shared-alice-apple/`)).length, 3)
  })
})

describe('a share request with a refused sharee', () => {
  it('changes nothing: the grants before the refusal are undone', async () => {
    assert.equal((await x.dav('alice', 'MKCALENDAR', `${CAL}/alice/pair/`)).status, 201)
    const sharee = (who: string) =>
      `<d:sharee><d:href>mailto:${email(who)}</d:href><d:share-access><d:read/></d:share-access></d:sharee>`
    const res = await x.dav(
      'alice',
      'POST',
      `${CAL}/alice/pair/`,
      `<d:share-resource xmlns:d="DAV:">${sharee('carol')}${sharee('alice')}</d:share-resource>`,
      SHARING,
    )
    assert.equal(res.status, 403)
    const acl = await x.multistatus('alice', 'PROPFIND', `${CAL}/alice/pair/`, propfind('<d:acl/>'), { depth: '0' })
    assert.doesNotMatch(JSON.stringify(acl), /principals\/carol/)
  })
})
