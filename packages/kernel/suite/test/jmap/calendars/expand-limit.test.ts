import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { MAX_EXPANDED_OCCURRENCES } from '../../../src/jmap/calendars/events.ts'
import { ALICE, type Harness, harness, type Json, only } from '../support.ts'

const A = ALICE.accountId
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars']

describe('CalendarEvent/query expandRecurrences bounds', () => {
  let h: Harness
  before(async () => {
    h = await harness()
  })
  after(() => h.close())
  const call = (calls: unknown[][]) => h.call(calls, { using: USING })

  it('refuses an expansion past MAX_EXPANDED_OCCURRENCES instances in all', async () => {
    const cal = (only(await call([['Calendar/get', { accountId: A }, 'c']])).list as Json[])[0].id
    const days = 395
    const events = Math.ceil(MAX_EXPANDED_OCCURRENCES / days) + 1
    const create = Object.fromEntries(
      Array.from({ length: events }, (_, i) => [
        `e${i}`,
        {
          calendarIds: { [cal]: true },
          title: `daily ${i}`,
          start: '2026-01-01T09:00:00',
          timeZone: 'Etc/UTC',
          duration: 'PT1H',
          recurrenceRule: { '@type': 'RecurrenceRule', frequency: 'daily' },
        },
      ]),
    )
    const made = only(await call([['CalendarEvent/set', { accountId: A, create }, 's']]))
    assert.equal(Object.keys(made.created).length, events)
    const query = (before: string) =>
      call([
        [
          'CalendarEvent/query',
          { accountId: A, expandRecurrences: true, filter: { after: '2026-01-01T00:00:00', before } },
          'q',
        ],
      ])
    const [[name, r]] = await query('2027-01-31T00:00:00')
    assert.deepEqual([name, r.type], ['error', 'cannotCalculateOccurrences'])
    const ok = only(await query('2026-01-08T00:00:00'))
    assert.equal(ok.ids.length, events * 7)
  })
})
