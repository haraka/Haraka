import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { type DirectoryBackend, directoryServiceRef, webAuthServiceRef } from '@haraka/auth'
import type { AccountId, PrincipalId } from '@haraka/core'
import { groupwareServiceRef } from '@haraka/groupware'
import { memoryDirectory, quota } from '../../../services/deliver/test/support/directory.ts'
import { type Started, start } from './support.ts'

const memory = memoryDirectory({
  principals: [
    { name: 'alice', emails: ['alice@local.test'], account: 'acct-alice' as AccountId, quota: quota(600) },
    { name: 'bob', displayName: 'Bob B', emails: ['bob@local.test'], account: 'acct-bob' as AccountId },
  ],
})
const directory: DirectoryBackend = {
  ...memory,
  principalByAccount: async (account) =>
    memory.principal(
      account === 'acct-alice'
        ? ('alice' as PrincipalId)
        : account === 'acct-bob'
          ? ('bob' as PrincipalId)
          : ('none' as PrincipalId),
    ),
  verifyPassword: async (_id, password) =>
    ({ ok: password === 'secret' }) as Awaited<ReturnType<DirectoryBackend['verifyPassword']>>,
}

const VCARD = 'BEGIN:VCARD\r\nVERSION:4.0\r\nUID:c1\r\nFN:Carol\r\nEMAIL:carol@x.test\r\nEND:VCARD\r\n'

describe('dav composition: store-sqlite groupware in store processes, dav.ini, the @haraka/dav service', () => {
  let s: Started
  let dir: string
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-dav-compose-'))
    s = await start(
      {
        services: ['store', '@haraka/dav', '@haraka/jmap'],
        store: {
          main: { driver: 'sqlite', blob: 'memory', search: 'none' },
          sqlite: { dir: path.join(dir, 'accounts') },
          processes: { count: 2 },
        },
        dav: {
          main: { allow_insecure: true },
          addressbook: { default_name: 'My Cards' },
          limits: { max_resource_size: '320B' },
        },
      },
      { services: [{ ref: directoryServiceRef, impl: directory }] },
    )
  })
  after(async () => {
    await s?.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const dav = (method: string, p: string, body?: string, headers: Record<string, string> = {}, password = 'secret') =>
    fetch(`http://127.0.0.1:${s.http}${p}`, {
      method,
      redirect: 'manual',
      headers: { authorization: `Basic ${Buffer.from(`alice@local.test:${password}`).toString('base64')}`, ...headers },
      ...(body !== undefined && { body }),
    })

  it('provides the groupware store beside the mail store', () => {
    assert.ok(s.server.services.find(groupwareServiceRef))
  })

  it('redirects the well-known paths without credentials (RFC 6764)', async () => {
    const res = await fetch(`http://127.0.0.1:${s.http}/.well-known/carddav`, { redirect: 'manual' })
    assert.equal(res.status, 301)
    assert.equal(res.headers.get('location'), '/dav/')
  })

  it('stores a card in the default address book named by dav.ini, in the account file', async () => {
    const put = await dav('PUT', '/dav/addressbooks/acct-alice/default/c1.vcf', VCARD, { 'content-type': 'text/vcard' })
    assert.equal(put.status, 201)
    assert.equal(await (await dav('GET', '/dav/addressbooks/acct-alice/default/c1.vcf')).text(), VCARD)
    const ms = await (
      await dav(
        'PROPFIND',
        '/dav/addressbooks/acct-alice/default/',
        '<d:propfind xmlns:d="DAV:"><d:prop><d:displayname/></d:prop></d:propfind>',
        { depth: '0' },
      )
    ).text()
    assert.match(ms, /<d:displayname>My Cards<\/d:displayname>/)
    assert.ok(fs.readdirSync(path.join(dir, 'accounts')).length > 0)
    const big = await dav(
      'PUT',
      '/dav/addressbooks/acct-alice/default/big.vcf',
      VCARD.replace('Carol', 'C'.repeat(300)),
    )
    assert.equal(big.status, 403)
  })

  it('counts groupware bytes against the directory STORAGE quota', async () => {
    const sizes: number[] = []
    let refused: Response | null = null
    for (let n = 0; n < 20 && refused === null; n++) {
      const body = VCARD.replace('UID:c1', `UID:q${n}`)
      const res = await dav('PUT', `/dav/addressbooks/acct-alice/default/q${n}.vcf`, body, {
        'content-type': 'text/vcard',
      })
      if (res.status === 201) sizes.push(body.length)
      else refused = res
    }
    assert.equal(refused?.status, 507)
    assert.match(await (refused as Response).text(), /quota-not-exceeded/)
    assert.ok(VCARD.length + sizes.reduce((a, b) => a + b, 0) <= 600)
    for (let n = 0; n < sizes.length; n++)
      assert.equal((await dav('DELETE', `/dav/addressbooks/acct-alice/default/q${n}.vcf`)).status, 204)
  })

  it("reads another user's principal through the directory, and 404s an unknown account", async () => {
    const ms = await (
      await dav(
        'PROPFIND',
        '/dav/principals/acct-bob/',
        '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:displayname/><c:calendar-user-address-set/><d:current-user-privilege-set/></d:prop></d:propfind>',
        { depth: '0' },
      )
    ).text()
    assert.match(ms, /<d:displayname>Bob B<\/d:displayname>/)
    assert.match(ms, /mailto:bob@local.test/)
    assert.doesNotMatch(ms, /write/)
    assert.equal((await dav('PROPFIND', '/dav/principals/acct-none/', undefined, { depth: '0' })).status, 404)
    assert.equal((await dav('PROPFIND', '/dav/addressbooks/acct-bob/', undefined, { depth: '0' })).status, 404)
  })

  it('refuses a wrong password and Basic without credentials', async () => {
    assert.equal((await dav('PROPFIND', '/dav/', undefined, { depth: '0' }, 'wrong')).status, 401)
    const res = await fetch(`http://127.0.0.1:${s.http}/dav/`, { method: 'PROPFIND' })
    assert.equal(res.status, 401)
    assert.match(res.headers.get('www-authenticate') ?? '', /Basic/)
  })

  it('composes the expander into CalDAV and JMAP, and the parser into the store verify', async () => {
    // beyond the index window (two years either side of now)
    const far = new Date().getUTCFullYear() + 9
    const daily = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//t//EN',
      'BEGIN:VEVENT',
      'UID:daily',
      'DTSTAMP:20260101T000000Z',
      `DTSTART:${far}0105T090000Z`,
      `DTEND:${far}0105T100000Z`,
      'RRULE:FREQ=DAILY;COUNT=3',
      'SUMMARY:Far',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n')
    assert.equal(
      (await dav('PUT', '/dav/calendars/acct-alice/default/daily.ics', daily, { 'content-type': 'text/calendar' }))
        .status,
      201,
    )
    const query = (start: string, end: string) =>
      `<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${start}" end="${end}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`
    // outside the index window only the expander can tell the 6th from the 7th
    assert.match(
      await (
        await dav('REPORT', '/dav/calendars/acct-alice/default/', query(`${far}0107T090000Z`, `${far}0107T091000Z`))
      ).text(),
      /daily\.ics/,
    )
    assert.doesNotMatch(
      await (
        await dav('REPORT', '/dav/calendars/acct-alice/default/', query(`${far}0108T090000Z`, `${far}0108T091000Z`))
      ).text(),
      /daily\.ics/,
    )
    const jmap = await fetch(`http://127.0.0.1:${s.http}/jmap/api`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from('alice@local.test:secret').toString('base64')}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars'],
        methodCalls: [
          [
            'CalendarEvent/query',
            {
              accountId: 'acct-alice',
              filter: { after: `${far}-01-01T00:00:00`, before: `${far}-02-01T00:00:00` },
              expandRecurrences: true,
              timeZone: 'Etc/UTC',
            },
            'q',
          ],
        ],
      }),
    })
    const result = (await jmap.json()) as { methodResponses: [string, { ids?: string[] }, string][] }
    assert.equal(result.methodResponses[0]?.[1].ids?.length, 3, JSON.stringify(result))
    const report = await s.server.services.get(groupwareServiceRef).verify('acct-alice' as AccountId)
    assert.ok(report.objects >= 1)
    assert.deepEqual(report.problems, [])
  })

  it('reports its health', () => {
    assert.ok(s.server.health().checks.some((c) => c.name === 'dav' && c.ok))
  })
})

describe('dav composition: s-auth web verifier', () => {
  let s: Started
  const seen: boolean[] = []
  const alice = {
    id: 'p1',
    kind: 'individual',
    name: 'alice',
    tenant: null,
    account: 'acct-w',
    emails: [],
    disabled: false,
  }
  const web = {
    async verifyRequest(request: Request, info: { secure?: boolean }) {
      seen.push(info.secure === true)
      return request.headers.get('authorization') === 'Bearer tok'
        ? { ok: true, principal: alice }
        : { ok: false, response: new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer' } }) }
    },
  }
  before(async () => {
    s = await start(
      { services: ['store', '@haraka/dav'], store: { main: { driver: 'memory', blob: 'memory', search: 'none' } } },
      { services: [{ ref: webAuthServiceRef, impl: web as never }] },
    )
  })
  after(() => s?.stop())

  it('authenticates through verifyRequest and tells it the request was plain http', async () => {
    const ok = await fetch(`http://127.0.0.1:${s.http}/dav/principals/acct-w/`, {
      method: 'PROPFIND',
      headers: { authorization: 'Bearer tok', depth: '0' },
    })
    assert.equal(ok.status, 207)
    const refused = await fetch(`http://127.0.0.1:${s.http}/dav/`, { method: 'PROPFIND', headers: { depth: '0' } })
    assert.equal(refused.status, 401)
    assert.equal(refused.headers.get('www-authenticate'), 'Bearer')
    assert.deepEqual(seen, [false, false])
  })
})
