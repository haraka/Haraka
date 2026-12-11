import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { JCal } from '#groupware'
import type { JmapPrincipal } from '../../../src/jmap/index.ts'
import { principalIdOf } from '../../../src/jmap/index.ts'
import { ALICE, BOB, type Harness, harness, type Json, only } from '../support.ts'

const A = ALICE.accountId
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars']

/** A delegate's changes in the owner's calendar schedule as the owner with SENT-BY. */
describe('JMAP Calendars: scheduling for the owner', () => {
  let h: Harness
  const sent: { principal: string; sentBy: string | null; after: JCal | null }[] = []
  before(async () => {
    h = await harness({
      server: {
        schedule: async (principal: JmapPrincipal, _before, after, _signal, sentBy) => {
          sent.push({ principal: principal.username, sentBy: sentBy?.username ?? null, after })
        },
      },
    })
  })
  after(() => h.close())
  const as = (token: string) => (calls: unknown[][]) => h.call(calls, { using: USING, token })

  it("invites as the owner with the delegate as SENT-BY, only with the owner's template iw", async () => {
    const alice = await h.sharing.actor(principalIdOf(ALICE))
    const cal = only(await as('alice-token')([['Calendar/get', { accountId: A }, 'c']])).list[0].id
    const party = {
      calendarIds: { [cal]: true },
      title: 'board meeting',
      start: '2026-09-01T10:00:00',
      timeZone: 'Etc/UTC',
      duration: 'PT1H',
      participants: {
        a: { calendarAddress: `mailto:${ALICE.emails[0]}`, roles: { owner: true, attendee: true } },
        g: { calendarAddress: 'mailto:guest@elsewhere.example', roles: { attendee: true } },
      },
    }
    const create = (token: string) =>
      as(token)([['CalendarEvent/set', { accountId: A, create: { e: party }, sendSchedulingMessages: true }, 's']])
    // write access to this calendar alone, without the account template's `iw`: the event may not go out
    const view = await h.sharing.openGroupware(alice, A)
    await view.setAcl(
      cal,
      { identifier: principalIdOf(BOB), rights: 'lrswite012' },
      { via: 'jmap', session: null, principal: null },
    )
    await view.close()
    const refused = only(await create('bob-token'))
    assert.match(refused.notCreated.e.description, /template/)
    assert.equal(sent.length, 0)
    await h.sharing.setAccountShare(alice, A, {
      grantee: principalIdOf(BOB),
      rights: { calendar: 'lrswite012' },
      send: null,
    })
    const r = only(await create('bob-token'))
    assert.ok(r.created.e, JSON.stringify(r))
    assert.equal(r.created.e.organizerCalendarAddress, `mailto:${ALICE.emails[0]}`)
    assert.deepEqual(
      sent.map((m) => [m.principal, m.sentBy]),
      [[ALICE.username, BOB.username]],
    )
    // the owner's own change schedules as itself
    const id = r.created.e.id as string
    only(
      await as('alice-token')([
        [
          'CalendarEvent/set',
          { accountId: A, update: { [id]: { title: 'board' } }, sendSchedulingMessages: true },
          's',
        ],
      ]),
    )
    assert.deepEqual(sent.at(-1) && [sent.at(-1)?.principal, sent.at(-1)?.sentBy], [ALICE.username, null])
    // the delegate cancels for the owner
    const gone = only(
      await as('bob-token')([
        ['CalendarEvent/set', { accountId: A, destroy: [id], sendSchedulingMessages: true }, 's'],
      ]),
    ) as Json
    assert.deepEqual(gone.destroyed, [id])
    assert.deepEqual(
      [sent.at(-1)?.principal, sent.at(-1)?.sentBy, sent.at(-1)?.after],
      [ALICE.username, BOB.username, null],
    )
  })
})
