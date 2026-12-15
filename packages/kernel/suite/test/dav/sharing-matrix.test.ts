import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { hasAnyRight, KNOWN_RIGHTS } from 'haraka/core'
import type { Grantee, Rights } from 'haraka/core'
import type { CollectionKind } from '#groupware'
import { expandMatrix, type MatrixCase, type MatrixRow } from '../../../../../conformance/sharing/matrix.ts'
import { email, ics, sharingServer, type SharingServer, type Who } from './sharing-server.ts'
import { find, props, text } from './support.ts'

/**
 * The DAV rows of the enforcement matrix (docs/reference/sharing.md §6), every case of `expandMatrix`, end to end: a
 * real server (createServer with the store and DAV services), HTTP requests as the actor, grants set through the
 * sharing service. Each case runs on the owner's URLs and, where the row applies to a collection, through the mount
 * in the actor's own home.
 */

const CAL = '/dav/calendars'
const BOOK = '/dav/addressbooks'

const vcard = (uid: string, fn: string) => `BEGIN:VCARD\r\nVERSION:4.0\r\nUID:${uid}\r\nFN:${fn}\r\nEND:VCARD\r\n`

const ICS = { 'content-type': 'text/calendar' }
const VCF = { 'content-type': 'text/vcard' }

/** One case's fixture as the actor sees it. */
export interface Env {
  readonly x: SharingServer
  readonly n: number
  readonly actor: Who
  readonly owner: Who
  readonly kind: CollectionKind
  /** The collection's name in the owner's home. */
  readonly name: string
  /** The collection's URL for the actor: the owner's, or the mount in the actor's home. */
  readonly url: string
  readonly object: string
}

/** A response as the matrix writes outcomes. */
export async function outcome(res: Response): Promise<string> {
  if (res.status < 300) return 'allowed'
  const body = await res.text()
  if (res.status === 404 || res.status === 409) return String(res.status)
  if (res.status === 403 && /need-privileges/.test(body)) return '403 need-privileges'
  return `${res.status} ${body}`
}

const PROPFIND = (...p: string[]) =>
  `<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/"><d:prop>${p.join('')}</d:prop></d:propfind>`
const PROPPATCH = (...p: string[]) =>
  `<d:propertyupdate xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/"><d:set><d:prop>${p.join('')}</d:prop></d:set></d:propertyupdate>`

/** Every property of a 207 answered 200: allowed; one 403: `property 403`. */
async function propertyOutcome(res: Response, refused: string): Promise<string> {
  if (res.status !== 207) return outcome(res)
  const statuses = [
    ...(props(parseBody(await res.text()))
      .values()
      .next()
      .value?.values() ?? []),
  ].map((p) => p.status)
  if (statuses.length && statuses.every((s) => s === 200)) return 'allowed'
  if (statuses.some((s) => s === 403)) return refused
  return `207 ${statuses.join(',')}`
}

import { parseXml } from '#dav'
const parseBody = (t: string) => parseXml(t)

/** What each DAV row does, as the actor. */
export const OPS: Readonly<Record<string, (e: Env) => Promise<string>>> = {
  'dav.home.list': async (e) => {
    const res = await e.x.dav(e.actor, 'PROPFIND', `${CAL}/${e.owner}/`, PROPFIND('<d:resourcetype/>'), {
      depth: '1',
    })
    if (res.status !== 207) return 'not listed'
    return (await res.text()).includes(`${CAL}/${e.owner}/${e.name}/`) ? 'allowed' : 'not listed'
  },
  'dav.collection.propfind': async (e) =>
    outcome(await e.x.dav(e.actor, 'PROPFIND', e.url, PROPFIND('<d:displayname/>'), { depth: '0' })),
  'dav.object.get': async (e) => outcome(await e.x.dav(e.actor, 'GET', `${e.url}${e.object}`)),
  'dav.report': async (e) => {
    const sync = await outcome(
      await e.x.dav(
        e.actor,
        'REPORT',
        e.url,
        '<d:sync-collection xmlns:d="DAV:"><d:sync-token/><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>',
      ),
    )
    const query = await outcome(
      await e.x.dav(
        e.actor,
        'REPORT',
        e.url,
        '<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"/></c:filter></c:calendar-query>',
        { depth: '1' },
      ),
    )
    return sync === query ? sync : `sync ${sync}, query ${query}`
  },
  'dav.put.new': async (e) => outcome(await e.x.dav(e.actor, 'PUT', `${e.url}new-${e.n}.ics`, ics(`new-${e.n}`), ICS)),
  'dav.put.update': async (e) =>
    outcome(await e.x.dav(e.actor, 'PUT', `${e.url}${e.object}`, ics(e.object, { summary: 'changed' }), ICS)),
  'dav.put.own': async (e) =>
    outcome(
      await e.x.dav(
        e.actor,
        'PUT',
        `${e.url}${e.object}`,
        ics(e.object, { summary: 'mine', organizer: email(e.actor) }),
        ICS,
      ),
    ),
  'dav.put.per-user': async (e) =>
    outcome(await e.x.dav(e.actor, 'PUT', `${e.url}${e.object}`, ics(e.object, { alarm: `mine${e.n}` }), ICS)),
  'dav.delete.object': async (e) => outcome(await e.x.dav(e.actor, 'DELETE', `${e.url}${e.object}`)),
  'dav.proppatch.per-user': async (e) =>
    propertyOutcome(
      await e.x.dav(
        e.actor,
        'PROPPATCH',
        e.url,
        PROPPATCH('<d:displayname>mine</d:displayname>', '<a:calendar-color>#FF0000</a:calendar-color>'),
      ),
      '403 need-privileges',
    ),
  'dav.proppatch.owner': async (e) =>
    propertyOutcome(
      await e.x.dav(e.actor, 'PROPPATCH', e.url, PROPPATCH('<c:calendar-description>owner</c:calendar-description>')),
      '403 need-privileges',
    ),
  'dav.delete.collection': async (e) => outcome(await e.x.dav(e.actor, 'DELETE', e.url)),
  'dav.acl.read': async (e) =>
    propertyOutcome(
      await e.x.dav(e.actor, 'PROPFIND', e.url, PROPFIND('<d:acl/>', '<d:invite/>'), { depth: '0' }),
      'property 403',
    ),
  'dav.share': async (e) =>
    outcome(
      await e.x.dav(
        e.actor,
        'POST',
        e.url,
        `<d:share-resource xmlns:d="DAV:"><d:sharee><d:href>mailto:${email('carol')}</d:href><d:share-access><d:read/></d:share-access></d:sharee></d:share-resource>`,
        { 'content-type': 'application/davsharing+xml' },
      ),
    ),
  'dav.card.put': async (e) =>
    outcome(await e.x.dav(e.actor, 'PUT', `${e.url}new-${e.n}.vcf`, vcard(`new-${e.n}`, 'New'), VCF)),
  'dav.card.get': async (e) => outcome(await e.x.dav(e.actor, 'GET', `${e.url}${e.object}`)),
  'dav.mkcalendar': async (e) => outcome(await e.x.dav(e.actor, 'MKCALENDAR', `${CAL}/${e.owner}/made-${e.n}/`)),
  'dav.inbox': async (e) =>
    outcome(
      await e.x.dav(e.actor, 'PROPFIND', `${CAL}/${e.owner}/inbox/`, PROPFIND('<d:resourcetype/>'), { depth: '0' }),
    ),
  'dav.schedule.reply': async (e) =>
    outcome(
      await e.x.dav(
        e.actor,
        'PUT',
        `${CAL}/${e.owner}/default/${e.object}`,
        ics(e.object, { organizer: 'boss@remote.example', attendees: [[email(e.owner), 'ACCEPTED']] }),
        ICS,
      ),
    ),
  'dav.schedule.invite': async (e) =>
    outcome(
      await e.x.dav(
        e.actor,
        'PUT',
        `${CAL}/${e.owner}/default/invite-${e.n}.ics`,
        ics(`invite-${e.n}`, { organizer: email(e.owner), attendees: [[email('carol'), 'NEEDS-ACTION']] }),
        ICS,
      ),
    ),
  'dav.freebusy': async (e) => {
    const body = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//test//EN',
      'METHOD:REQUEST',
      'BEGIN:VFREEBUSY',
      `UID:fb-${e.n}`,
      'DTSTAMP:20260101T000000Z',
      'DTSTART:20260601T000000Z',
      'DTEND:20260602T000000Z',
      `ORGANIZER:mailto:${email(e.actor)}`,
      `ATTENDEE:mailto:${email(e.owner)}`,
      'END:VFREEBUSY',
      'END:VCALENDAR',
      '',
    ].join('\r\n')
    const res = await e.x.dav(e.actor, 'POST', `${CAL}/${e.actor}/outbox/`, body, ICS)
    if (res.status !== 200) return outcome(res)
    return /FREEBUSY[;:]/.test(await res.text()) ? 'allowed' : 'not counted'
  },
}

/** The rows whose operation reaches a collection by URL: run again through the actor's mount. */
export const MOUNTED = new Set([
  'dav.collection.propfind',
  'dav.object.get',
  'dav.report',
  'dav.put.new',
  'dav.put.update',
  'dav.put.own',
  'dav.put.per-user',
  'dav.delete.object',
  'dav.proppatch.per-user',
  'dav.proppatch.owner',
  'dav.acl.read',
  'dav.share',
  'dav.card.put',
  'dav.card.get',
])

/** An actor who knows nothing of the object may also get the 404 of a missing one. */
export function acceptable(c: MatrixCase): readonly string[] {
  const blind =
    c.actor === 'none' ||
    c.actor === 'other-tenant' ||
    c.actor === 'revoked' ||
    (c.grant !== null && !hasAnyRight(c.grant, KNOWN_RIGHTS))
  return blind && c.expect !== 'allowed' ? [c.expect, '404'] : [c.expect]
}

/**
 * Through the mount, an unknown collection is a missing one in the actor's own home: PUT into it is 409 (RFC 4918
 * §9.7.1), as for any missing collection.
 */
function acceptableMounted(c: MatrixCase): readonly string[] {
  const base = acceptable(c)
  return base.includes('404') && /\.put\.|card\.put/.test(c.row.id) ? [...base, '409'] : base
}

let serial = 0

async function setup(x: SharingServer, row: MatrixRow, actor: Who, mounted: boolean) {
  const n = ++serial
  const account = row.kind === 'account'
  const owner: Who = account ? 'erin' : 'alice'
  const kind: CollectionKind = row.kind === 'addressbook' ? 'addressbook' : 'calendar'
  const name = `case-${n}`
  let object = ''
  if (account) {
    object = `reply-${n}.ics`
    if (row.id === 'dav.schedule.reply') {
      const put = await x.dav(
        owner,
        'PUT',
        `${CAL}/${owner}/default/${object}`,
        ics(object, { organizer: 'boss@remote.example', attendees: [[email(owner), 'NEEDS-ACTION']] }),
        ICS,
      )
      assert.equal(put.status, 201)
    }
  } else if (kind === 'calendar') {
    assert.equal((await x.dav(owner, 'MKCALENDAR', `${CAL}/${owner}/${name}/`)).status, 201)
    object = `e${n}.ics`
    const organizer = row.id === 'dav.put.own' ? { organizer: email(actor) } : {}
    const put = await x.dav(owner, 'PUT', `${CAL}/${owner}/${name}/${object}`, ics(object, organizer), ICS)
    assert.equal(put.status, 201)
  } else {
    const mkcol = await x.dav(
      owner,
      'MKCOL',
      `${BOOK}/${owner}/${name}/`,
      '<d:mkcol xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:set><d:prop><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype></d:prop></d:set></d:mkcol>',
    )
    assert.equal(mkcol.status, 201)
    object = `c${n}.vcf`
    assert.equal(
      (await x.dav(owner, 'PUT', `${BOOK}/${owner}/${name}/${object}`, vcard(object, `Card ${n}`), VCF)).status,
      201,
    )
  }
  const home = kind === 'calendar' ? CAL : BOOK
  const url = mounted && actor !== owner ? `${home}/${actor}/shared-${owner}-${name}/` : `${home}/${owner}/${name}/`
  return { n, owner, kind, name, object, url }
}

/** Runs one case; for `revoked`, the operation before and after the owner removes the grant. */
async function runCase(x: SharingServer, c: MatrixCase, mounted: boolean): Promise<string> {
  const op = OPS[c.row.id] as (e: Env) => Promise<string>
  const actor: Who =
    c.actor === 'owner' ? (c.row.kind === 'account' ? 'erin' : 'alice') : c.actor === 'other-tenant' ? 'dave' : 'bob'
  const grantee: Grantee | null =
    c.actor === 'owner' || c.actor === 'none'
      ? null
      : c.actor === 'group'
        ? ('team' as Grantee)
        : c.actor === 'anyone' || c.actor === 'other-tenant'
          ? 'anyone'
          : ('bob' as Grantee)
  const f = await setup(x, c.row, actor, mounted)
  const grant = async (rights: Rights | null) => {
    if (grantee === null) return
    if (c.row.kind === 'account') await x.share(f.owner, grantee, rights === null ? null : { calendar: rights })
    else
      await x.grant(f.owner, f.kind, f.name, grantee, rights).catch((err: unknown) => {
        // a destructive operation may have removed the collection already
        if (!/no (calendar|addressbook)/.test(String(err))) throw err
      })
  }
  if (c.grant !== null) await grant(c.grant)
  // a mount exists once subscribed: group and anyone grants start unsubscribed
  if (mounted && grantee !== null && c.grant !== null) {
    const view = await x.sharing.openGroupware(await x.actor(actor), f.owner as never).catch(() => null)
    const id = await x.collectionId(f.owner, f.kind, f.name)
    await view
      ?.updateCollection(id as never, { isSubscribed: true }, { via: 'admin', session: null, principal: null })
      .catch(() => null)
  }
  const env: Env = { x, actor, ...f }
  try {
    if (c.actor !== 'revoked') return await op(env)
    const first = await op(env)
    if (first !== 'allowed') return `before the revocation: ${first}`
    await grant(null)
    return await op(env)
  } finally {
    // no grant reaches the next case
    if (grantee !== null) await grant(null)
  }
}

function suite(mounted: boolean) {
  describe(`enforcement matrix, DAV rows, ${mounted ? 'through the mount in the actor’s home' : 'owner URLs'}`, () => {
    let x: SharingServer
    before(async () => {
      x = await sharingServer()
    })
    after(() => x?.stop())
    const cases = expandMatrix().filter((c) => c.row.protocol === 'dav' && (!mounted || MOUNTED.has(c.row.id)))
    for (const row of [...new Set(cases.map((c) => c.row))])
      it(row.id, async () => {
        const wrong: string[] = []
        for (const c of cases.filter((k) => k.row === row)) {
          const got = await runCase(x, c, mounted)
          const ok = mounted ? acceptableMounted(c) : acceptable(c)
          if (!ok.includes(got)) wrong.push(`${c.actor} (${c.grant ?? '-'}): ${got}, expected ${ok.join(' / ')}`)
        }
        assert.deepEqual(wrong, [])
      })
  })
}

suite(false)
suite(true)

it('covers every DAV row of the matrix', () => {
  const ids = new Set(
    expandMatrix()
      .filter((c) => c.row.protocol === 'dav')
      .map((c) => c.row.id),
  )
  assert.deepEqual(
    [...ids].filter((id) => !OPS[id]),
    [],
  )
  void find
  void text
})
